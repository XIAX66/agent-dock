import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  ArrowDown,
  ArrowUp,
  AtSign,
  ChevronDown,
  ChevronRight,
  File,
  GripVertical,
  ImageIcon,
  LocateFixed,
  Pencil,
  Sparkles,
  X
} from 'lucide-react';
import { useBi } from './i18n';
import { HoverTooltip } from './HoverTooltip';
import {
  draftHasAnnotationContent,
  moveQuoteDraft,
  reorderQuoteDraft,
  type QuoteDraft,
  type WorkstreamMention
} from './multi-quote';
import { useActiveShellMode } from './mobile/shell-mode';

function autosize(el: HTMLTextAreaElement | null, max = 140) {
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, max)}px`;
}

/**
 * 多段引用构造器（输入框内部的结构化插槽，与正文原地批注共享同一 QuoteDraft 真源）：
 * - 常态零占用；有引用时是一列无框行：序号 + 2px 竖引线 + 单行原文 + 附件/技能芯片 + 原文下方的内联批注；
 * - 与正文内联批注实时双向同步（文字、图片/文件/技能附件、增删与拖拽重排即时一致）；
 * - hover / 聚焦时来源小标淡出、换成 定位/原地编辑 ↑ ↓ ✎ × 微工具；序号可拖拽排序；
 * - 与 @事项 胶囊同处一个输入框，层级清楚。
 */
export function MultiQuoteSlot({
  drafts,
  mentions,
  flashId,
  activeDraftId,
  focusRequest,
  onChange,
  onReorder,
  onRemoveReference,
  onLocateInline,
  onMentionsChange,
  onFocusEditor,
  onSubmit,
  onCleared
}: {
  drafts: QuoteDraft[];
  mentions: WorkstreamMention[];
  flashId?: string;
  /** 正文当前正处于原地编辑态的批注 ID（底部对应行同步柔和标亮）。 */
  activeDraftId?: string;
  /** 从正文角标/预览卡点击「定位到底部输入框」时触发滚动并聚焦对应行。 */
  focusRequest?: { id: string; nonce: number };
  onChange(next: QuoteDraft[]): void;
  /** 用户手动上移/下移/拖拽重排时的回调（用于尊重用户手动顺序）。 */
  onReorder?(next: QuoteDraft[]): void;
  onRemoveReference?(draftId: string, referenceId: string): void;
  /** 点击「在正文中编辑/定位」回到正文对应锚点并展开原地批注。 */
  onLocateInline?(draftId: string): void;
  onMentionsChange(next: WorkstreamMention[]): void;
  onFocusEditor(): void;
  onSubmit(): void;
  /** 清空后由父级给出 4 秒「撤销」。 */
  onCleared?(previous: QuoteDraft[]): void;
}) {
  const L = useBi();
  const isPhoneShell = useActiveShellMode() === 'phone';
  const [collapsed, setCollapsed] = useState(false);
  const [editingId, setEditingId] = useState<string>();
  const [dragId, setDragId] = useState<string>();
  const [overId, setOverId] = useState<string>();
  const [freshIds, setFreshIds] = useState<Set<string>>(new Set());
  const previousIds = useRef<string[]>(drafts.map(item => item.id));
  const listRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef(new Map<string, HTMLDivElement>());
  const replyRefs = useRef(new Map<string, HTMLTextAreaElement>());

  useEffect(() => {
    const before = new Set(previousIds.current);
    const added = drafts.filter(item => !before.has(item.id)).map(item => item.id);
    previousIds.current = drafts.map(item => item.id);
    if (!added.length) return;
    setCollapsed(false);
    setFreshIds(new Set(added));
    requestAnimationFrame(() => { if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight; });
    const timer = setTimeout(() => setFreshIds(new Set()), 400);
    return () => clearTimeout(timer);
  }, [drafts]);

  useEffect(() => {
    if (!focusRequest) return;
    setCollapsed(false);
    const raf = requestAnimationFrame(() => {
      rowRefs.current.get(focusRequest.id)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      const input = replyRefs.current.get(focusRequest.id);
      if (input) {
        input.focus();
        const len = input.value.length;
        input.setSelectionRange(len, len);
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [focusRequest]);

  useEffect(() => {
    for (const el of replyRefs.current.values()) autosize(el);
  }, [drafts, collapsed]);

  if (!drafts.length && !mentions.length) return null;
  const replied = drafts.filter(item => draftHasAnnotationContent(item)).length;
  const totalRefs = drafts.reduce((sum, item) => sum + (item.references?.length ?? 0), 0);

  const commitOrder = (next: QuoteDraft[]) => {
    if (onReorder) onReorder(next);
    else onChange(next);
  };
  const update = (id: string, patch: Partial<QuoteDraft>) => onChange(drafts.map(item => item.id === id ? { ...item, ...patch } : item));
  const remove = (id: string) => onChange(drafts.filter(item => item.id !== id));
  const removeRef = (draftId: string, referenceId: string) => {
    if (onRemoveReference) {
      onRemoveReference(draftId, referenceId);
      return;
    }
    onChange(drafts.map(item => {
      if (item.id !== draftId || !item.references?.length) return item;
      const filtered = item.references.filter(ref => ref.id !== referenceId);
      if (!filtered.length) {
        const rest = { ...item };
        delete rest.references;
        return rest;
      }
      return { ...item, references: filtered };
    }));
  };

  const onReplyKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>, index: number, id: string) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      onSubmit();
      return;
    }
    if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      commitOrder(moveQuoteDraft(drafts, id, event.key === 'ArrowUp' ? -1 : 1));
      requestAnimationFrame(() => replyRefs.current.get(id)?.focus());
      return;
    }
    if ((event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) || (event.key === 'Tab' && !event.shiftKey)) {
      event.preventDefault();
      const next = drafts[index + 1];
      if (next) replyRefs.current.get(next.id)?.focus();
      else onFocusEditor();
    }
  };

  return (
    <div data-testid="multi-quote-slot" className="mx-1.5 mb-1 mt-0.5 flex flex-col">
      {mentions.length > 0 && (
        <div className="mb-1.5 flex flex-wrap gap-1.5">
          {mentions.map(mention => (
            <span
              key={mention.id}
              data-testid="workstream-mention-chip"
              className="ui-chip-in inline-flex h-[26px] max-w-full items-center gap-1.5 rounded-md bg-zinc-100 pl-2 pr-1 text-[12.5px] text-zinc-800"
            >
              <AtSign size={12} className="shrink-0 text-zinc-400"/>
              <span className="min-w-0 truncate">{mention.title}</span>
              {mention.stage && <span className="shrink-0 text-zinc-400">· {mention.stage}</span>}
              <HoverTooltip content={L('移除事项（发送时附带它的精简上下文）', 'Remove workstream (it adds a compact context when sent)')}>
                <button
                  type="button"
                  aria-label={L('移除事项', 'Remove workstream')}
                  onClick={() => onMentionsChange(mentions.filter(item => item.id !== mention.id))}
                  className="grid h-[18px] w-[18px] shrink-0 place-items-center rounded text-zinc-400 hover:bg-zinc-200 hover:text-zinc-800"
                >
                  <X size={11}/>
                </button>
              </HoverTooltip>
            </span>
          ))}
        </div>
      )}
      {drafts.length > 0 && (
        <>
          {(drafts.length >= 2 || collapsed || isPhoneShell || totalRefs > 0) && (
            <div className={`mb-0.5 flex items-center gap-1 pr-0.5 text-[12.5px] text-zinc-400 ${isPhoneShell ? 'h-8' : 'h-6 text-[12px]'}`}>
              <button
                type="button"
                data-testid="multi-quote-toggle"
                aria-expanded={!collapsed}
                onClick={() => setCollapsed(value => !value)}
                className={`inline-flex items-center gap-1 rounded px-0.5 tabular-nums text-zinc-500 hover:text-zinc-800 ${isPhoneShell ? 'h-8' : ''}`}
              >
                {collapsed ? <ChevronRight size={13}/> : <ChevronDown size={13}/>}
                <span>
                  {L(`${drafts.length} 段引用`, `${drafts.length} ${drafts.length === 1 ? 'quote' : 'quotes'}`)}
                  {replied ? L(` · ${replied} 条批注`, ` · ${replied} ${replied === 1 ? 'note' : 'notes'}`) : ''}
                  {totalRefs ? L(` · ${totalRefs} 项引用`, ` · ${totalRefs} ${totalRefs === 1 ? 'ref' : 'refs'}`) : ''}
                </span>
              </button>
              <span className="flex-1"/>
              <button
                type="button"
                data-testid="multi-quote-clear"
                onClick={() => { const previous = drafts; onChange([]); onCleared?.(previous); }}
                className={`rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800 ${isPhoneShell ? 'h-8 px-2.5 text-[13px]' : 'px-1.5 py-0.5'}`}
              >
                {L('清空', 'Clear')}
              </button>
            </div>
          )}
          {!collapsed && (
            <div
              ref={listRef}
              className={`-mx-1 max-h-[172px] overflow-y-auto px-1 pb-0.5 ${drafts.length > 2 ? 'ui-scroll-fade pb-3' : ''}`}
            >
              {drafts.map((draft, index) => {
                const editing = editingId === draft.id;
                const isActiveInline = activeDraftId === draft.id;
                const hasNote = draftHasAnnotationContent(draft);
                const dropBelow = dragId ? drafts.findIndex(item => item.id === dragId) < index : false;
                return (
                  <div
                    key={draft.id}
                    ref={el => { if (el) rowRefs.current.set(draft.id, el); else rowRefs.current.delete(draft.id); }}
                    data-testid="multi-quote-row"
                    data-quote-id={draft.id}
                    data-active-inline={isActiveInline ? 'true' : undefined}
                    onDragOver={event => { if (dragId) { event.preventDefault(); setOverId(draft.id); } }}
                    onDragLeave={() => setOverId(current => current === draft.id ? undefined : current)}
                    onDrop={event => {
                      event.preventDefault();
                      if (dragId) commitOrder(reorderQuoteDraft(drafts, dragId, draft.id));
                      setDragId(undefined);
                      setOverId(undefined);
                    }}
                    className={`group/quote relative grid grid-cols-[20px_minmax(0,1fr)_auto] gap-x-2 rounded-lg px-1 pb-1 pt-1 transition-colors ${
                      isActiveInline
                        ? 'bg-amber-50/75 ring-1 ring-inset ring-amber-200/80'
                        : 'hover:bg-zinc-50 focus-within:bg-zinc-50'
                    } ${
                      freshIds.has(draft.id) ? 'ui-quote-row-in' : ''
                    } ${flashId === draft.id ? 'ui-quote-row-flash' : ''} ${overId === draft.id && dragId !== draft.id ? (dropBelow ? 'shadow-[0_2px_0_rgb(var(--zinc-400))]' : 'shadow-[0_-2px_0_rgb(var(--zinc-400))]') : ''}`}
                  >
                    <span
                      draggable
                      aria-hidden="true"
                      onDragStart={event => {
                        setDragId(draft.id);
                        event.dataTransfer.effectAllowed = 'move';
                        try { event.dataTransfer.setData('text/plain', draft.id); } catch { /* Safari */ }
                      }}
                      onDragEnd={() => { setDragId(undefined); setOverId(undefined); }}
                      className="flex h-[20px] cursor-grab select-none items-center justify-center pt-0.5 text-[11px] tabular-nums"
                    >
                      <span
                        data-testid="multi-quote-index"
                        className={`grid h-[18px] min-w-[18px] place-items-center rounded-full px-1 text-[10.5px] font-semibold leading-none group-hover/quote:hidden ${
                          isActiveInline
                            ? 'ui-annotation-badge ui-annotation-badge-active'
                            : hasNote
                              ? 'ui-annotation-badge ui-annotation-badge-filled'
                              : 'bg-zinc-100 text-zinc-500'
                        }`}
                      >
                        {index + 1}
                      </span>
                      <GripVertical size={12} className="hidden text-zinc-400 group-hover/quote:block"/>
                    </span>
                    {editing ? (
                      <textarea
                        autoFocus
                        defaultValue={draft.excerpt}
                        rows={2}
                        aria-label={L('裁剪引用原文', 'Trim quoted text')}
                        ref={el => autosize(el, 160)}
                        onInput={event => autosize(event.currentTarget, 160)}
                        onBlur={event => {
                          const value = event.currentTarget.value.trim();
                          if (value) update(draft.id, { excerpt: value });
                          setEditingId(undefined);
                        }}
                        onKeyDown={event => {
                          if (event.key === 'Escape') { event.preventDefault(); setEditingId(undefined); }
                          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); event.currentTarget.blur(); }
                        }}
                        className="w-full resize-none border-0 border-l-2 border-zinc-500 bg-transparent py-0 pl-2 text-[13px] leading-[1.55] text-zinc-800 outline-none"
                      />
                    ) : (
                      <button
                        type="button"
                        title={draft.excerpt}
                        onClick={() => replyRefs.current.get(draft.id)?.focus()}
                        className={`min-w-0 border-l-2 pl-2 text-left text-[13px] leading-[1.55] ${
                          isActiveInline
                            ? 'border-amber-500 text-zinc-700'
                            : isPhoneShell
                              ? 'border-zinc-400 text-zinc-700'
                              : 'border-zinc-300 text-zinc-500'
                        }`}
                      >
                        <span className="line-clamp-1 whitespace-pre-wrap break-words group-focus-within/quote:line-clamp-3">{draft.excerpt}</span>
                      </button>
                    )}
                    <span className={`relative flex items-start justify-end ${isPhoneShell ? 'h-8 min-w-[66px] gap-0.5' : 'h-[22px] min-w-[118px]'}`}>
                      {!isPhoneShell && draft.label && (
                        <span className="whitespace-nowrap text-[11px] leading-[22px] text-zinc-400 group-focus-within/quote:hidden group-hover/quote:hidden max-sm:hidden">
                          {draft.label}
                        </span>
                      )}
                      {isPhoneShell ? (
                        <>
                          {onLocateInline && (
                            <button
                              type="button"
                              data-testid="multi-quote-locate-inline"
                              aria-label={L('在正文中编辑批注', 'Edit inline annotation')}
                              onClick={() => onLocateInline(draft.id)}
                              className="grid h-8 w-8 place-items-center rounded-lg text-zinc-400 active:bg-zinc-200/70"
                            >
                              <LocateFixed size={15}/>
                            </button>
                          )}
                          <button
                            type="button"
                            aria-label={L('移除引用', 'Remove quote')}
                            onClick={() => remove(draft.id)}
                            className="grid h-8 w-8 place-items-center rounded-lg text-zinc-400 active:bg-zinc-200/70"
                          >
                            <X size={15}/>
                          </button>
                        </>
                      ) : (
                        <span className="pointer-events-none absolute -right-0.5 -top-px flex opacity-0 transition-opacity group-focus-within/quote:pointer-events-auto group-focus-within/quote:opacity-100 group-hover/quote:pointer-events-auto group-hover/quote:opacity-100 max-sm:pointer-events-auto max-sm:opacity-100">
                          {onLocateInline && (
                            <QuoteTool
                              label={L('定位并在正文编辑', 'Locate & edit inline')}
                              testId="multi-quote-locate-inline"
                              onClick={() => onLocateInline(draft.id)}
                            >
                              <LocateFixed size={12.5}/>
                            </QuoteTool>
                          )}
                          <QuoteTool label={L('上移', 'Move up')} disabled={index === 0} onClick={() => commitOrder(moveQuoteDraft(drafts, draft.id, -1))}><ArrowUp size={13}/></QuoteTool>
                          <QuoteTool label={L('下移', 'Move down')} disabled={index === drafts.length - 1} onClick={() => commitOrder(moveQuoteDraft(drafts, draft.id, 1))}><ArrowDown size={13}/></QuoteTool>
                          <QuoteTool label={L('裁剪原文', 'Trim quote')} onClick={() => setEditingId(draft.id)}><Pencil size={12}/></QuoteTool>
                          <QuoteTool label={L('移除引用', 'Remove quote')} onClick={() => remove(draft.id)}><X size={13}/></QuoteTool>
                        </span>
                      )}
                    </span>
                    {draft.references && draft.references.length > 0 && (
                      <div
                        data-testid="multi-quote-row-refs"
                        className="col-span-2 col-start-2 mt-1 flex flex-wrap gap-1 pl-[10px]"
                      >
                        {draft.references.map(ref => (
                          <span
                            key={ref.id}
                            data-testid="multi-quote-ref-chip"
                            data-ref-kind={ref.kind}
                            className={`inline-flex max-w-full items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] ${
                              ref.kind === 'skill'
                                ? 'border-amber-200 bg-amber-50/85 text-amber-800'
                                : 'border-zinc-200 bg-zinc-50 text-zinc-600'
                            }`}
                          >
                            {ref.kind === 'image' ? (
                              ref.url
                                ? <img src={ref.url} alt={ref.label} className="h-3.5 w-3.5 shrink-0 rounded-sm object-cover"/>
                                : <ImageIcon size={10.5} className="shrink-0 text-zinc-400"/>
                            ) : ref.kind === 'skill' ? (
                              <Sparkles size={10.5} className="shrink-0 text-amber-600"/>
                            ) : (
                              <File size={10.5} className="shrink-0 text-zinc-400"/>
                            )}
                            <span className="min-w-0 truncate font-mono">{ref.label}</span>
                            <button
                              type="button"
                              data-testid="multi-quote-ref-remove"
                              aria-label={L(`移除 ${ref.label}`, `Remove ${ref.label}`)}
                              onClick={() => removeRef(draft.id, ref.id)}
                              className="grid h-3.5 w-3.5 shrink-0 place-items-center rounded text-zinc-400 hover:bg-zinc-200/70 hover:text-zinc-900"
                            >
                              <X size={9.5}/>
                            </button>
                          </span>
                        ))}
                      </div>
                    )}
                    <textarea
                      ref={el => { if (el) replyRefs.current.set(draft.id, el); else replyRefs.current.delete(draft.id); }}
                      data-testid="multi-quote-reply"
                      rows={1}
                      value={draft.reply}
                      placeholder={L('针对这段写一句批注（可选）', 'Add a note for this quote (optional)')}
                      aria-label={L(`第 ${index + 1} 段批注`, `Note for quote ${index + 1}`)}
                      onChange={event => { update(draft.id, { reply: event.target.value }); autosize(event.target); }}
                      onKeyDown={event => onReplyKeyDown(event, index, draft.id)}
                      className="col-span-2 col-start-2 min-h-[24px] w-full resize-none overflow-hidden border-0 bg-transparent py-0.5 pl-[10px] text-[14px] leading-[1.55] text-zinc-900 outline-none placeholder:text-zinc-400 max-sm:text-[16px]"
                    />
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function QuoteTool({ label, testId, disabled, onClick, children }: { label: string; testId?: string; disabled?: boolean; onClick(): void; children: React.ReactNode }) {
  return (
    <HoverTooltip content={label}>
      <button
        type="button"
        data-testid={testId}
        aria-label={label}
        disabled={disabled}
        onClick={onClick}
        className="grid h-[23px] w-[23px] place-items-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-200/70 hover:text-zinc-800 disabled:opacity-30"
      >
        {children}
      </button>
    </HoverTooltip>
  );
}
