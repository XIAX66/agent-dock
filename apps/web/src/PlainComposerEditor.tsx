import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef } from 'react';
import type { ComposerEditorHandle, ComposerEditorProps } from './ComposerEditor';
import { registerFilePasteHandler } from './context-menu/dom-registries';
import {
  computeClampedTextareaHeight,
  createPlainComposerLiveState,
  extractPlainSlashCaretContext,
  PLAIN_TEXTAREA_DEFAULT_MAX_HEIGHT_PX
} from './plain-composer-utils';

/**
 * 纯文本消息输入框（原生 <textarea>）。
 *
 * 与 Milkdown 富文本模式共享同一套 `ComposerEditorHandle` 契约：
 * - 零 Markdown 实时转换、零反斜杠转义，粘贴代码与特殊符号原样保留；
 * - 同步维护实时文本与选区，确保同一事件内命令式写入后立即 `getValue()` 读到最新值；
 * - 完整支持 `/` 命令与 Skill 菜单、文件粘贴/拖放、IME 组合态保护与防跳动自适应高度。
 */
export const PlainComposerEditor = forwardRef<ComposerEditorHandle, ComposerEditorProps>(function PlainComposerEditor(props, ref) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const liveRef = useRef<ReturnType<typeof createPlainComposerLiveState> | null>(null);
  if (!liveRef.current) {
    liveRef.current = createPlainComposerLiveState(props.value);
  }
  liveRef.current.syncExternalProp(props.value);

  const lastHasContent = useRef<boolean | undefined>(undefined);
  const lastSlashContext = useRef<string | undefined>(undefined);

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
    const prevScrollTop = el.scrollTop;
    const computedMax = typeof getComputedStyle === 'function'
      ? Number.parseFloat(getComputedStyle(el).maxHeight)
      : Number.NaN;
    const maxHeight = Number.isFinite(computedMax) && computedMax > 0
      ? computedMax
      : PLAIN_TEXTAREA_DEFAULT_MAX_HEIGHT_PX;
    el.style.height = 'auto';
    const { heightPx, overflows } = computeClampedTextareaHeight(el.scrollHeight, maxHeight);
    el.style.height = `${heightPx}px`;
    if (overflows) {
      el.scrollTop = prevScrollTop;
    }
  };

  useLayoutEffect(() => {
    resizeTextarea();
    const el = textareaRef.current;
    const live = liveRef.current;
    if (el && live) {
      const pending = live.consumePendingSelection();
      if (pending !== null) {
        const pos = Math.max(0, Math.min(pending, el.value.length));
        el.setSelectionRange(pos, pos);
      }
    }
  }, [props.value, props.hasTopBar]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    return registerFilePasteHandler(el, files => latest.current.onFiles(files));
  }, []);

  useEffect(() => {
    const live = liveRef.current!;
    const current = live.getValue();
    reportContent(current);
    reportSlashContext(current, live.getSelection().start);
  }, [props.value]);

  useImperativeHandle(ref, () => ({
    focus: () => { textareaRef.current?.focus(); },
    blur: () => { textareaRef.current?.blur(); },
    textBeforeCaret: () => liveRef.current!.textBeforeCaret(),
    replaceSlashWith: text => {
      const replaced = liveRef.current!.replaceSlashWith(text);
      if (!replaced) return false;
      reportContent(replaced.value);
      reportSlashContext(replaced.value, replaced.caret);
      latest.current.onChange(replaced.value);
      return true;
    },
    insertAtCaret: text => {
      const inserted = liveRef.current!.insertAtCaret(text);
      reportContent(inserted.value);
      reportSlashContext(inserted.value, inserted.caret);
      latest.current.onChange(inserted.value);
    },
    hasContent: () => liveRef.current!.hasContent(),
    getValue: () => liveRef.current!.getValue(),
    setValue: value => {
      const updated = liveRef.current!.setValue(value);
      reportContent(updated.value);
      reportSlashContext(updated.value, updated.caret);
      latest.current.onChange(updated.value);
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
          const target = event.target;
          const updated = liveRef.current!.applyDomInput(target.value, target.selectionStart, target.selectionEnd);
          reportContent(updated.value);
          reportSlashContext(updated.value, updated.caret);
          latest.current.onChange(updated.value);
        }}
        onSelect={event => {
          const target = event.currentTarget;
          const synced = liveRef.current!.applyDomSelect(target.value, target.selectionStart, target.selectionEnd);
          if (synced) reportSlashContext(synced.value, synced.caret);
        }}
        onCompositionStart={() => {
          latest.current.compositionGuard.start();
        }}
        onCompositionEnd={() => {
          latest.current.compositionGuard.end();
          latest.current.onCompositionEnd?.();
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
