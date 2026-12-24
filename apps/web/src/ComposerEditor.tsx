import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Editor, defaultValueCtx, editorViewCtx, editorViewOptionsCtx, parserCtx, prosePluginsCtx, rootCtx, schemaCtx } from '@milkdown/kit/core';
import { commonmark, linkSchema } from '@milkdown/kit/preset/commonmark';
import { gfm, remarkGFMPlugin, strikethroughInputRule, strikethroughSchema, wrapInTaskListInputRule } from '@milkdown/kit/preset/gfm';
import { clipboard } from '@milkdown/kit/plugin/clipboard';
import { history } from '@milkdown/kit/plugin/history';
import { indent } from '@milkdown/kit/plugin/indent';
import { trailing } from '@milkdown/kit/plugin/trailing';
import { $inputRule, getMarkdown, replaceAll } from '@milkdown/kit/utils';
import { markRule } from '@milkdown/kit/prose';
import { AllSelection, Plugin, Selection } from '@milkdown/kit/prose/state';
import { DOMParser, DOMSerializer } from '@milkdown/kit/prose/model';
import type { Ctx } from '@milkdown/kit/ctx';
import { registerRichEditableAdapter } from './context-menu/editable-adapter';
import { continueList, indentListItem, isInListItem, redundantListMarkerTransaction } from './composer-list';
import type { CompositionGuard } from './composer-keyboard';
import { linkedPasteToken, needsPasteSeparator, pastedLink } from './composer-paste';
import type { ComposerEditorMode } from './composer-prefs';
import { PlainComposerEditor } from './PlainComposerEditor';
import {
  createControlledValueSync,
  extractSlashCaretContext,
  hasDocContent,
  resolveMarkdownSyncDelayMs
} from './composer-editor-sync';
import '@milkdown/kit/prose/view/style/prosemirror.css';

// 禁用单波浪号删除线（与 MarkdownContent 的 remark-gfm 配置保持一致），避免粘贴或恢复草稿时
// 中文数字区间（如 5,500~7,500 ... 6~8）被误解析为删除线并改写成 ~~...~~。
export const COMPOSER_REMARK_GFM_OPTIONS = { singleTilde: false } as const;
export const DOUBLE_TILDE_STRIKETHROUGH_INPUT_RULE_RE = /(?<![\w:/~])(~~)(?!~)(.+?)(?<!~)\1(?!\w|\/|~)$/;

// 链接 mark 设成 inclusive:false：光标停在链接末尾继续打字时不会自动继承 link mark，
// 粘贴进来的新文字也不会被塞进上一枚链接里（这是「贴到链接后面」粘成一团的另一半原因）。
const exclusiveLinkSchema = linkSchema.extendSchema(base => ctx => ({ ...base(ctx), inclusive: false }));
export const composerCommonmark = commonmark
  // linkSchema 是 [schemaCtx, mark] 两个 plugin；extendSchema 返回的新版本同样是这两个，
  // 只在第一个位置整组换掉，第二个跳过，避免重复注册。
  .flatMap(plugin => plugin === linkSchema[0] ? exclusiveLinkSchema : plugin === linkSchema[1] ? [] : [plugin]);
const doubleTildeStrikethroughInputRule = $inputRule(ctx =>
  markRule(DOUBLE_TILDE_STRIKETHROUGH_INPUT_RULE_RE, strikethroughSchema.type(ctx))
);
// 任务清单不在这次列表修复范围内，保留原有行为：打字不自动变成 checklist；
// 同时将实时删除线输入规则收紧为标准双波浪号 ~~...~~，避免手打单波浪号区间误触发删除线。
export const composerGfm = gfm
  .filter(plugin => plugin !== wrapInTaskListInputRule)
  .map(plugin => plugin === strikethroughInputRule ? doubleTildeStrikethroughInputRule : plugin);

/**
 * 消息输入框的 Markdown 实时编辑。
 *
 * 用 Milkdown（ProseMirror + remark）做真正的所见即所得：正文里不再出现 `#`、`**`、
 * 反引号这些语法标记，输入 `**粗体**`、`# 标题` 时由 input rule 当场变成对应格式，
 * 光标移动也不会把源码「露」出来。发送的仍然是 Markdown（getMarkdown），消息区
 * 照旧用 MarkdownContent 渲染。
 *
 * 没选 Milkdown Crepe 那一层：它的斜杠菜单/顶部工具栏会和本组件已有的 `/` 命令面板、
 * 底栏冲突，而 ProseMirror 的编辑语义与 GFM 支持在 core preset 里已经完整。
 */
export interface ComposerEditorHandle {
  focus(): void;
  /** 主动让编辑区失焦，用于移动端打开模型/参数选择器前立即收起软键盘。 */
  blur(): void;
  /** 光标前当前文本块的纯文本，用于 `/` 查询（不要拿它当 Markdown 偏移）。 */
  textBeforeCaret(): string;
  /** 若光标前是 `/查询`，用 text 就地替换查询部分（保留前导空白），返回是否命中。 */
  replaceSlashWith(text: string): boolean;
  /** 在光标处插入文本；前一个字符不是空白时自动补一个空格。 */
  insertAtCaret(text: string): void;
  /** O(1) 短路检查实时文档是否包含非空白正文或原子内容，避免按键时触发全文 Markdown 序列化。 */
  hasContent(): boolean;
  getValue(): string;
  setValue(value: string): void;
}

export interface ComposerEditorProps {
  /** 编辑器模式：`rich`（Milkdown 所见即所得，默认）或 `plain`（原生纯文本 textarea）。 */
  mode?: ComposerEditorMode;
  value: string;
  /** 可以传带响应式断点的节点，小屏用更短的提示，避免占位文字压住工具栏。 */
  placeholder: ReactNode;
  ariaLabel: string;
  onChange(value: string): void;
  /** 光标前当前文本块的纯文本；`/` 面板用它判断查询词。 */
  onCaretChange(before: string): void;
  /** 文档里是否有非空白正文；用于同步更新发送按钮/Enter 的可用态。 */
  onContentChange?(hasContent: boolean): void;
  /** 返回 true 表示已处理（Enter 发送、命令面板选择等），编辑器会阻止默认行为。 */
  onKeydown(event: KeyboardEvent): boolean;
  /** 与 Composer.keyboard 共享的输入法组合态。 */
  compositionGuard: CompositionGuard;
  /** 顶部存在顶栏（左上角交互插件或右上角执行引擎）时收紧上内边距，避免顶部留白过厚。 */
  hasTopBar?: boolean;
  /** Enter 不用于发送时（如 Cmd/Ctrl+Enter 或仅点击发送），允许普通 Enter 在列表内续项/退出列表。 */
  enterInsertsNewline?: boolean;
  /** 输入法组合结束时通知上层（用于安全释放延迟的模式切换等操作）。 */
  onCompositionEnd?(): void;
  onFiles(files: File[]): void;
}

/** 空文档 = 只剩一个空段落；只有图片没有文字时不算空，不该盖住占位提示。 */
function isEmptyDoc(doc: { childCount: number; firstChild: { type: { name: string }; content: { size: number } } | null }): boolean {
  return doc.childCount === 0 || (doc.childCount === 1 && doc.firstChild?.type.name === 'paragraph' && doc.firstChild.content.size === 0);
}

function textBeforeCaret(ctx: Ctx): string {
  const { selection } = ctx.get(editorViewCtx).state;
  const { $from } = selection;
  if (!$from.parent.isTextblock) return '';
  // leafText 传 \n：Shift+Enter 插入的 hardbreak 在草稿里应算作空白，而不是被吞掉。
  return $from.parent.textBetween(0, $from.parentOffset, undefined, '\n');
}

function replaceSlashIn(ctx: Ctx, text: string): boolean {
  const view = ctx.get(editorViewCtx);
  const { state } = view;
  const { selection } = state;
  const { $from } = selection;
  if (!$from.parent.isTextblock) return false;
  const before = $from.parent.textBetween(0, $from.parentOffset, undefined, '\n');
  const match = before.match(/(?:^|\s)\/[^\s/]*$/);
  if (!match) return false;
  // 只删 `/query`，保留前面用来分隔的空白（与旧的 textarea 实现一致）。
  const slash = match[0].startsWith('/') ? match[0] : match[0].slice(1);
  const end = selection.from;
  view.dispatch(state.tr.insertText(text, end - slash.length, end).scrollIntoView());
  return true;
}

/**
 * 在光标处插入一段**已经算好分隔符**的文本。
 *
 * `setStoredMarks([])` 明确丢掉光标继承来的 mark：光标若停在上一枚链接的末尾，
 * 直接插入会带着 link mark 一起塞进那枚链接里（「贴到链接后面」粘成一团的另一半原因）。
 */
function insertTextAtCaret(ctx: Ctx, text: string): void {
  const view = ctx.get(editorViewCtx);
  const { state } = view;
  const tr = state.tr.setStoredMarks([]).insertText(text, state.selection.from, state.selection.to).scrollIntoView();
  view.dispatch(tr);
}

/** 把一段 Markdown 解析成 ProseMirror Slice（和 Milkdown clipboard 插件同样的路径）。 */
function markdownSlice(ctx: Ctx, markdown: string) {
  const doc = ctx.get(parserCtx)(markdown);
  const schema = ctx.get(schemaCtx);
  const dom = DOMSerializer.fromSchema(schema).serializeFragment(doc.content);
  return DOMParser.fromSchema(schema).parseSlice(dom);
}

function insertAtCaretIn(ctx: Ctx, text: string): void {
  const view = ctx.get(editorViewCtx);
  const { state } = view;
  const { from } = state.selection;
  const before = state.selection.$from.parent.isTextblock
    ? state.selection.$from.parent.textBetween(0, state.selection.$from.parentOffset, undefined, '\n')
    : '';
  insertTextAtCaret(ctx, before && !/\s$/.test(before) ? ` ${text}` : text);
}

function caretToEnd(ctx: Ctx): void {
  const view = ctx.get(editorViewCtx);
  view.dispatch(view.state.tr.setSelection(Selection.atEnd(view.state.doc)).scrollIntoView());
}

/**
 * 列表相关的按键必须在捕获阶段先处理：Enter 已经被「发送」占用，列表续项只能用
 * Shift+Enter；Tab/Shift+Tab 也要在 Milkdown 的 indent 插件之前改成真正的层级移动。
 */
function handleListKey(ctx: Ctx, event: KeyboardEvent, allowPlainEnter = false): boolean {
  const view = ctx.get(editorViewCtx);
  const listItemType = view.state.schema.nodes.list_item;
  if (!listItemType) return false;

  if (event.key === 'Tab' && !event.metaKey && !event.ctrlKey && !event.altKey) {
    // 不在列表里时不接管：普通 Tab 仍由 Milkdown 插入缩进，Shift+Tab 保持原行为。
    if (!isInListItem(view.state, listItemType)) return false;
    const transaction = indentListItem(view.state, listItemType, event.shiftKey);
    if (transaction) view.dispatch(transaction.scrollIntoView());
    // 第一项没有上一项可挂靠时 sink 会失败，但也不该退化成插入两个空格。
    return true;
  }

  const isListEnter = event.key === 'Enter' && (
    event.shiftKey || (allowPlainEnter && !event.metaKey && !event.ctrlKey && !event.altKey)
  );
  if (!isListEnter) return false;
  const transaction = continueList(view.state, listItemType);
  if (!transaction) return false;
  view.dispatch(transaction.scrollIntoView());
  return true;
}

const RichComposerEditor = forwardRef<ComposerEditorHandle, ComposerEditorProps>(function RichComposerEditor(props, ref) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<Editor | null>(null);
  const latest = useRef(props);
  latest.current = props;
  // 外部写入（发送后清空、退回队列、选择命令）期间屏蔽内部同步，避免自己触发一轮 onChange。
  const suppressing = useRef(false);
  const ready = useRef(false);
  // 只把「从空到有 / 从有到空」的变化报给父级，避免每次按键都触发一次 setState。
  const lastHasContent = useRef<boolean | undefined>(undefined);
  // 只把活跃 `/命令` 查询变化报给父级，长段普通输入零 state 更新、零拷贝。
  const lastSlashContext = useRef<string | undefined>(undefined);
  const valueSync = useRef(createControlledValueSync(props.value));
  const syncTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const dirtyMarkdown = useRef(false);
  const [empty, setEmpty] = useState(() => !props.value.trim());

  const clearScheduledSync = () => {
    if (syncTimer.current !== undefined) {
      clearTimeout(syncTimer.current);
      syncTimer.current = undefined;
    }
  };

  const isEditorComposing = (instance?: Editor | null): boolean => {
    if (latest.current.compositionGuard.composing) return true;
    const target = instance ?? editor.current;
    if (!target) return false;
    try {
      return Boolean(target.action(ctx => ctx.get(editorViewCtx).composing));
    } catch {
      return false;
    }
  };

  const reportContent = (doc: Parameters<typeof hasDocContent>[0]) => {
    const hasContent = hasDocContent(doc);
    if (lastHasContent.current === hasContent) return;
    lastHasContent.current = hasContent;
    latest.current.onContentChange?.(hasContent);
  };

  const reportSlashContext = (state: { selection: { $from: { parent: { isTextblock: boolean; textBetween(from: number, to: number, blockSeparator?: string, leafText?: string): string }; parentOffset: number } } }) => {
    const { $from } = state.selection;
    const nextContext = extractSlashCaretContext($from.parent, $from.parentOffset);
    if (lastSlashContext.current === nextContext) return;
    lastSlashContext.current = nextContext;
    latest.current.onCaretChange(nextContext);
  };

  const flushMarkdownSync = (instance?: Editor | null) => {
    clearScheduledSync();
    if (!dirtyMarkdown.current || suppressing.current) return;
    const target = instance ?? editor.current;
    if (!target || !ready.current) return;
    // 中文/东亚输入法组合进行中严禁全文序列化并回流 React state，待 compositionend 后再同步。
    if (isEditorComposing(target)) return;
    dirtyMarkdown.current = false;
    const markdown = target.action(getMarkdown());
    if (markdown === latest.current.value) return;
    valueSync.current.recordInternalEmit(markdown);
    latest.current.onChange(markdown);
  };

  const scheduleMarkdownSync = (docSize: number, deferCheckUntilFire = false) => {
    dirtyMarkdown.current = true;
    clearScheduledSync();
    // 组合态期间只标脏不启定时器，避免候选词停留超过 200ms 时主线程卡顿；
    // compositionend 捕获阶段 ProseMirror 的 view.composing 可能晚 1 拍清零，允许直接排期并在触发时再复核。
    if (!deferCheckUntilFire && isEditorComposing()) return;
    const delayMs = resolveMarkdownSyncDelayMs(docSize);
    syncTimer.current = setTimeout(() => {
      syncTimer.current = undefined;
      flushMarkdownSync();
    }, delayMs);
  };

  const applyExternalValue = (instance: Editor, nextValue: string) => {
    clearScheduledSync();
    dirtyMarkdown.current = false;
    suppressing.current = true;
    instance.action(replaceAll(nextValue));
    instance.action(caretToEnd);
    suppressing.current = false;
    const view = instance.action(ctx => ctx.get(editorViewCtx));
    setEmpty(isEmptyDoc(view.state.doc));
    reportContent(view.state.doc);
    reportSlashContext(view.state);
  };

  useLayoutEffect(() => {
    const hostElement = host.current;
    if (!hostElement) return;
    // 这个标记必须是每次 effect 自己的局部变量：StrictMode 会 mount→unmount→mount，
    // 若共用 ref，第一次 create() 在重新挂载之后才 resolve，会把「已取消」覆盖成 false，
    // 于是两个编辑器实例都留在 DOM 里。
    let cancelled = false;
    let unregisterEditable: (() => void) | null = null;
    const initialValue = latest.current.value;
    valueSync.current.reset(initialValue);
    lastHasContent.current = undefined;
    lastSlashContext.current = undefined;
    const instance = Editor.make()
      .config(ctx => {
        ctx.set(rootCtx, hostElement);
        ctx.set(defaultValueCtx, initialValue);
        ctx.set(remarkGFMPlugin.options.key, COMPOSER_REMARK_GFM_OPTIONS);
        // ProseMirror 的根节点是 contenteditable；无障碍名和移动端键盘行为都挂在这里。
        ctx.set(editorViewOptionsCtx, {
          attributes: {
            'aria-label': latest.current.ariaLabel,
            'aria-multiline': 'true',
            spellcheck: 'true'
          }
        });
      })
      .use(composerCommonmark)
      .use(composerGfm)
      .use(history)
      .use(clipboard)
      .use(indent)
      .use(trailing)
      .config(ctx => {
        // 用统一 ProseMirror 插件取代 @milkdown/plugin-listener：
        // 1) 空态/内容态用 O(1) 短路检查实时同步，不拼接全文 textContent；
        // 2) 斜杠查询仅回看光标前有界窗口且仅在查询词变化时通知父组件；
        // 3) Markdown 序列化按文档体积自适应防抖，组合态期间挂起，失焦时立即落盘。
        const syncPlugin = new Plugin({
          view: () => ({
            update: (nextView, prevState) => {
              if (cancelled) return;
              const docChanged = !prevState.doc.eq(nextView.state.doc);
              const selectionChanged = !prevState.selection.eq(nextView.state.selection);
              if (docChanged) {
                setEmpty(isEmptyDoc(nextView.state.doc));
                reportContent(nextView.state.doc);
                if (!suppressing.current) {
                  scheduleMarkdownSync(nextView.state.doc.content.size);
                }
              }
              if (docChanged || selectionChanged) {
                reportSlashContext(nextView.state);
              }
            }
          }),
          props: {
            handleDOMEvents: {
              blur: () => {
                if (!cancelled) flushMarkdownSync();
                return false;
              }
            }
          }
        });
        // 续项后用户手打的「2.」会删掉；首个「1.」仍交给 commonmark 的 input rule。
        const listMarkerDeduper = new Plugin({
          props: {
            handleTextInput: (view, from, to, text) => {
              const listItemType = view.state.schema.nodes.list_item;
              if (!listItemType) return false;
              const transaction = redundantListMarkerTransaction(view.state, listItemType, from, to, text);
              if (!transaction) return false;
              view.dispatch(transaction.scrollIntoView());
              return true;
            }
          }
        });
        ctx.update(prosePluginsCtx, plugins => [...plugins, syncPlugin, listMarkerDeduper]);
      });

    void instance.create().then(created => {
      if (cancelled) { void created.destroy(); return; }
      editor.current = created;
      ready.current = true;
      const view = created.action(ctx => ctx.get(editorViewCtx));
      unregisterEditable = registerRichEditableAdapter(hostElement, {
        kind: 'prosemirror',
        isReadOnly: () => false,
        isComposing: () => isEditorComposing(created),
        hasContent: () => hasDocContent(created.action(ctx => ctx.get(editorViewCtx).state.doc)),
        getSelectedText: () => created.action(ctx => {
          const { state } = ctx.get(editorViewCtx);
          const { from, to } = state.selection;
          return from < to ? state.doc.textBetween(from, to, '\n') : '';
        }),
        focus: () => created.action(ctx => ctx.get(editorViewCtx).focus()),
        selectAll: () => created.action(ctx => {
          const v = ctx.get(editorViewCtx);
          v.focus();
          v.dispatch(v.state.tr.setSelection(new AllSelection(v.state.doc)));
        }),
        deleteSelection: () => created.action(ctx => {
          const v = ctx.get(editorViewCtx);
          const { from, to } = v.state.selection;
          if (from >= to) return false;
          v.focus();
          v.dispatch(v.state.tr.deleteSelection().scrollIntoView());
          return true;
        }),
        insertPlainText: text => created.action(ctx => {
          const v = ctx.get(editorViewCtx);
          v.focus();
          insertTextAtCaret(ctx, text);
          return true;
        }),
        insertRichPaste: payload => {
          if (payload.files?.length) {
            latest.current.onFiles(payload.files);
            return true;
          }
          const plain = payload.text ?? '';
          const html = payload.html ?? '';
          const link = pastedLink(plain, html);
          if (link) {
            const token = linkedPasteToken(link);
            created.action(ctx => {
              const v = ctx.get(editorViewCtx);
              v.focus();
              const { state } = v;
              const { $from } = state.selection;
              const before = $from.parent.isTextblock ? $from.parent.textBetween(0, $from.parentOffset, undefined, '\n') : '';
              const separator = needsPasteSeparator(before) ? ' ' : '';
              const slice = markdownSlice(ctx, token);
              const tr = state.tr.setStoredMarks([]);
              if (separator) tr.insertText(separator, state.selection.from, state.selection.to);
              tr.replaceSelection(slice);
              tr.setStoredMarks([]);
              v.dispatch(tr.scrollIntoView());
            });
            return true;
          }
          if (plain) {
            created.action(ctx => {
              const v = ctx.get(editorViewCtx);
              v.focus();
              const slice = markdownSlice(ctx, plain);
              v.dispatch(v.state.tr.replaceSelection(slice).scrollIntoView());
            });
            return true;
          }
          return false;
        }
      });
      setEmpty(isEmptyDoc(view.state.doc));
      reportContent(view.state.doc);
      reportSlashContext(view.state);
      // 外部 value 可能在 create() 完成前就写进来了（例如新标签带着草稿挂载）。
      // 仅当外部 props.value 与初始 defaultValueCtx 不同才触发同步，避免初始挂载多跑一次全文 getMarkdown()。
      const current = latest.current.value;
      if (current !== initialValue) {
        valueSync.current.reset(current);
        applyExternalValue(created, current);
      }
    });

    const flushBeforeHide = () => {
      if (!cancelled) flushMarkdownSync();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flushBeforeHide();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', flushBeforeHide);

    return () => {
      const created = editor.current;
      // 卸载前先将防抖中尚未同步的富文本草稿立即 flush 给父级，避免全局默认模式切换等卸载路径丢字。
      if (dirtyMarkdown.current && !suppressing.current && ready.current && created) {
        dirtyMarkdown.current = false;
        try {
          const markdown = created.action(getMarkdown());
          if (markdown !== latest.current.value) {
            valueSync.current.recordInternalEmit(markdown);
            latest.current.onChange(markdown);
          }
        } catch {
          /* ignore if view is already torn down */
        }
      }
      cancelled = true;
      unregisterEditable?.();
      unregisterEditable = null;
      ready.current = false;
      clearScheduledSync();
      dirtyMarkdown.current = false;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', flushBeforeHide);
      editor.current = null;
      // create() 还没 resolve 时由上面的 then 负责销毁。
      if (created) void created.destroy();
    };
  }, []);

  // 外部值变化（发送后清空、退回队列、选择命令）同步进编辑器。
  // 自己触发的 onChange 回声直接跳过，绝不调用 getMarkdown()/replaceAll() 破坏正在进行的输入或中文 IME 组合。
  useEffect(() => {
    const instance = editor.current;
    if (!instance || !ready.current) return;
    const resolution = valueSync.current.resolvePropSync(props.value, isEditorComposing(instance));
    if (resolution.action !== 'apply') return;
    if (instance.action(getMarkdown()) === resolution.value) return;
    applyExternalValue(instance, resolution.value);
  }, [props.value]);

  useImperativeHandle(ref, () => ({
    focus: () => { editor.current?.action(ctx => ctx.get(editorViewCtx).focus()); },
    blur: () => {
      editor.current?.action(ctx => {
        const dom = ctx.get(editorViewCtx).dom;
        if (dom instanceof HTMLElement) dom.blur();
      });
    },
    textBeforeCaret: () => editor.current?.action(textBeforeCaret) ?? latest.current.value,
    replaceSlashWith: text => editor.current?.action(ctx => replaceSlashIn(ctx, text)) ?? false,
    insertAtCaret: text => { editor.current?.action(ctx => insertAtCaretIn(ctx, text)); },
    hasContent: () => {
      const instance = editor.current;
      if (!instance || !ready.current) return latest.current.value.trim().length > 0;
      return instance.action(ctx => hasDocContent(ctx.get(editorViewCtx).state.doc));
    },
    getValue: () => editor.current?.action(getMarkdown()) ?? latest.current.value,
    setValue: value => {
      const instance = editor.current;
      if (!instance) {
        valueSync.current.reset(value);
        latest.current.onChange(value);
        return;
      }
      valueSync.current.reset(value);
      applyExternalValue(instance, value);
      // 外部写入期间已屏蔽内部同步，这里显式回灌一次，父级的受控 value 才能跟上。
      latest.current.onChange(value);
    }
  }), []);

  return <div ref={host} className="composer-editor" data-has-top-bar={props.hasTopBar ? 'true' : undefined}
    // compositionend 之后浏览器可能再补一个 isComposing=false 的 Enter；
    // 组合态必须在编辑器上记录，键盘处理才能认出这一下。
    onCompositionStartCapture={() => {
      latest.current.compositionGuard.start();
      clearScheduledSync();
    }}
    onCompositionEndCapture={() => {
      latest.current.compositionGuard.end();
      const instance = editor.current;
      if (instance && ready.current) {
        const deferred = valueSync.current.flushPendingExternal();
        if (deferred !== undefined) {
          if (instance.action(getMarkdown()) !== deferred) {
            applyExternalValue(instance, deferred);
          }
          latest.current.onCompositionEnd?.();
          return;
        }
        if (dirtyMarkdown.current) {
          const docSize = instance.action(ctx => ctx.get(editorViewCtx).state.doc.content.size);
          scheduleMarkdownSync(docSize, true);
        }
      }
      latest.current.onCompositionEnd?.();
    }}
    onKeyDownCapture={event => {
      // 捕获阶段先于 ProseMirror 的 keymap：Enter 发送；Shift+Enter 普通段落换行、列表内续项。
      const ime = latest.current.compositionGuard.classify(event.nativeEvent);
      // 组合中不 preventDefault，交给浏览器/输入法确认候选词。
      if (ime === 'composing') return;
      // compositionend 后补发的 Enter 不属于用户输入：吞掉，别让它插入换行。
      if (ime === 'composition-enter') {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      const key = event.key;
      // 普通字符/方向键/退格等直接放行，既不进 Milkdown ctx 也不触发 Composer 键盘分发。
      if (key !== 'Enter' && key !== 'Escape' && key !== 'Tab') return;
      // 列表续项/缩进先于 Composer 的 Enter 发送与其他 keymap。
      if ((key === 'Tab' || (key === 'Enter' && event.shiftKey)) && editor.current?.action(ctx => handleListKey(ctx, event.nativeEvent, false))) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (key === 'Tab') return;
      if (latest.current.onKeydown(event.nativeEvent)) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      // 当 Enter 用于换行且未被上层（如 `/` 命令面板）消费时，支持列表内普通 Enter 续项/空项退出。
      if (
        key === 'Enter'
        && !event.shiftKey
        && !event.metaKey
        && !event.ctrlKey
        && !event.altKey
        && latest.current.enterInsertsNewline
        && editor.current?.action(ctx => handleListKey(ctx, event.nativeEvent, true))
      ) {
        event.preventDefault();
        event.stopPropagation();
      }
    }} onPasteCapture={event => {
    const clipboardData = event.clipboardData;
    if (!clipboardData) return;
    const items = Array.from(clipboardData.items);
    const files: File[] = [];
    for (const item of items) {
      if (item.kind !== 'file') continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
    if (files.length) {
      event.preventDefault();
      event.stopPropagation();
      latest.current.onFiles(files);
      return;
    }
    // 只接管「剪贴板就是一条链接」的粘贴：Milkdown 默认会把复制来的 <a> 直接插到光标处，
    // 光标停在上一枚链接/正文末尾时就会粘成一团。这里改插一个独立的 Markdown 链接 token，
    // 并在与前文相连时补一个空格；解析成 Slice 走一次普通事务，markdownUpdated 照常回灌，
    // 不额外调 onChange（listener 有 200ms debounce，手动回灌会和它抢）。
    // 其余富文本/多行粘贴原样交给 Milkdown，避免改坏格式。
    const link = pastedLink(clipboardData.getData('text/plain'), clipboardData.getData('text/html'));
    if (!link || !editor.current) return;
    event.preventDefault();
    event.stopPropagation();
    const token = linkedPasteToken(link);
    editor.current.action(ctx => {
      const view = ctx.get(editorViewCtx);
      const { state } = view;
      const { $from } = state.selection;
      const before = $from.parent.isTextblock ? $from.parent.textBetween(0, $from.parentOffset, undefined, '\n') : '';
      const separator = needsPasteSeparator(before) ? ' ' : '';
      // 分隔空格不能用 `markdownSlice(' ' + token)`：remark 会裁掉段落行首空白，空格会被吃掉，
      // 链接又粘回前文。改成两次写入的同一事务：先插普通文本空格，再 replaceSelection 插解析好的
      // 链接 Slice；结尾再清一次 stored marks，保证后续输入不继承 link mark。
      const slice = markdownSlice(ctx, token);
      const tr = state.tr.setStoredMarks([]);
      if (separator) tr.insertText(separator, state.selection.from, state.selection.to);
      tr.replaceSelection(slice);
      tr.setStoredMarks([]);
      view.dispatch(tr.scrollIntoView());
    });
  }} onDropCapture={event => {
    const files = event.dataTransfer?.files;
    if (!files?.length) return;
    event.preventDefault();
    event.stopPropagation();
    latest.current.onFiles(Array.from(files));
  }} onDragOverCapture={event => {
    if (!event.dataTransfer?.types?.includes('Files')) return;
    event.preventDefault();
    event.stopPropagation();
  }}>
    {empty && <div className="composer-editor-placeholder" aria-hidden="true">{props.placeholder}</div>}
  </div>;
});

export const ComposerEditor = forwardRef<ComposerEditorHandle, ComposerEditorProps>(function ComposerEditor(props, ref) {
  if (props.mode === 'plain') {
    return <PlainComposerEditor {...props} ref={ref}/>;
  }
  return <RichComposerEditor {...props} ref={ref}/>;
});
