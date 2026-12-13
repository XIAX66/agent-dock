import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef } from 'react';
import type { ComposerEditorHandle, ComposerEditorProps } from './ComposerEditor';
import {
  extractPlainSlashCaretContext,
  insertPlainTextAtCaret,
  replacePlainSlashAtCaret
} from './plain-composer-utils';

/**
 * 纯文本消息输入框（原生 <textarea>）。
 *
 * 与 Milkdown 富文本模式共享同一套 `ComposerEditorHandle` 契约：
 * - 零 Markdown 实时转换、零反斜杠转义，粘贴代码与特殊符号原样保留；
 * - 完整支持 `/` 命令与 Skill 菜单、文件粘贴/拖放、IME 组合态保护与自适应高度。
 */
export const PlainComposerEditor = forwardRef<ComposerEditorHandle, ComposerEditorProps>(function PlainComposerEditor(props, ref) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const lastHasContent = useRef<boolean | undefined>(undefined);
  const lastSlashContext = useRef<string | undefined>(undefined);
  const pendingSelection = useRef<number | null>(null);

  const reportContent = (text: string) => {
    const hasContent = text.trim().length > 0;
    if (lastHasContent.current === hasContent) return;
    lastHasContent.current = hasContent;
    latest.current.onContentChange?.(hasContent);
  };

  const reportSlashContext = (text: string, caretOffset: number) => {
    const nextContext = extractPlainSlashCaretContext(text, caretOffset);
    if (lastSlashContext.current === nextContext) return;
    lastSlashContext.current = nextContext;
    latest.current.onCaretChange(nextContext);
  };

  const resizeTextarea = () => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  };

  useLayoutEffect(() => {
    resizeTextarea();
    const el = textareaRef.current;
    if (el && pendingSelection.current !== null) {
      const pos = Math.max(0, Math.min(pendingSelection.current, el.value.length));
      pendingSelection.current = null;
      el.setSelectionRange(pos, pos);
    }
  }, [props.value, props.hasTopBar]);

  useEffect(() => {
    reportContent(props.value);
    const el = textareaRef.current;
    const caret = el ? (el.selectionStart ?? props.value.length) : props.value.length;
    reportSlashContext(props.value, caret);
  }, [props.value]);

  useImperativeHandle(ref, () => ({
    focus: () => { textareaRef.current?.focus(); },
    textBeforeCaret: () => {
      const el = textareaRef.current;
      const current = el?.value ?? latest.current.value;
      const caret = el ? (el.selectionStart ?? current.length) : current.length;
      return current.slice(0, caret);
    },
    replaceSlashWith: text => {
      const el = textareaRef.current;
      const current = el?.value ?? latest.current.value;
      const caret = el ? (el.selectionStart ?? current.length) : current.length;
      const replaced = replacePlainSlashAtCaret(current, caret, text);
      if (!replaced) return false;
      pendingSelection.current = replaced.caret;
      reportContent(replaced.value);
      reportSlashContext(replaced.value, replaced.caret);
      latest.current.onChange(replaced.value);
      return true;
    },
    insertAtCaret: text => {
      const el = textareaRef.current;
      const current = el?.value ?? latest.current.value;
      const start = el ? (el.selectionStart ?? current.length) : current.length;
      const end = el ? (el.selectionEnd ?? start) : start;
      const inserted = insertPlainTextAtCaret(current, start, end, text);
      pendingSelection.current = inserted.caret;
      reportContent(inserted.value);
      reportSlashContext(inserted.value, inserted.caret);
      latest.current.onChange(inserted.value);
    },
    hasContent: () => {
      const current = textareaRef.current?.value ?? latest.current.value;
      return current.trim().length > 0;
    },
    getValue: () => textareaRef.current?.value ?? latest.current.value,
    setValue: value => {
      pendingSelection.current = value.length;
      reportContent(value);
      reportSlashContext(value, value.length);
      latest.current.onChange(value);
    }
  }), []);

  const empty = props.value.length === 0;

  return (
    <div
      className="composer-editor composer-editor-plain"
      data-testid="composer-editor-plain"
      data-has-top-bar={props.hasTopBar ? 'true' : undefined}
      onDropCapture={event => {
        const files = event.dataTransfer?.files;
        if (!files?.length) return;
        event.preventDefault();
        event.stopPropagation();
        latest.current.onFiles(Array.from(files));
      }}
      onDragOverCapture={event => {
        if (!event.dataTransfer?.types?.includes('Files')) return;
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <textarea
        ref={textareaRef}
        rows={1}
        value={props.value}
        aria-label={props.ariaLabel}
        spellCheck
        className="composer-plain-textarea"
        onChange={event => {
          const next = event.target.value;
          const caret = event.target.selectionStart ?? next.length;
          reportContent(next);
          reportSlashContext(next, caret);
          latest.current.onChange(next);
        }}
        onSelect={event => {
          const target = event.currentTarget;
          reportSlashContext(target.value, target.selectionStart ?? target.value.length);
        }}
        onCompositionStart={() => {
          latest.current.compositionGuard.start();
        }}
        onCompositionEnd={() => {
          latest.current.compositionGuard.end();
        }}
        onKeyDown={event => {
          const ime = latest.current.compositionGuard.classify(event.nativeEvent);
          if (ime === 'composing') return;
          if (ime === 'composition-enter') {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          const key = event.key;
          if (key !== 'Enter' && key !== 'Escape') return;
          if (!latest.current.onKeydown(event.nativeEvent)) return;
          event.preventDefault();
          event.stopPropagation();
        }}
        onPaste={event => {
          const clipboardData = event.clipboardData;
          if (!clipboardData) return;
          const files: File[] = [];
          for (const item of Array.from(clipboardData.items)) {
            if (item.kind !== 'file') continue;
            const file = item.getAsFile();
            if (file) files.push(file);
          }
          if (!files.length) return;
          event.preventDefault();
          event.stopPropagation();
          latest.current.onFiles(files);
        }}
      />
      {empty && <div className="composer-editor-placeholder" aria-hidden="true">{props.placeholder}</div>}
    </div>
  );
});
