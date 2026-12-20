import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { ArrowDown, ArrowUp, AtSign, ChevronDown, ChevronRight, GripVertical, Pencil, X } from 'lucide-react';
import { useBi } from './i18n';
import { HoverTooltip } from './HoverTooltip';
import { moveQuoteDraft, reorderQuoteDraft, type QuoteDraft, type WorkstreamMention } from './multi-quote';
import { useActiveShellMode } from './mobile/shell-mode';

function autosize(el: HTMLTextAreaElement | null, max = 140) {
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, max)}px`;
}

/**
 * 多段引用构造器（输入框内部的结构化插槽）：
 * - 常态零占用；有引用时是一列无框行：序号 + 2px 竖引线 + 单行原文 + 原文下方的内联批注；
 * - hover / 聚焦时来源小标淡出、换成 ↑ ↓ ✎ × 微工具；序号可拖拽排序；
 * - 与 @事项 胶囊同处一个输入框，层级清楚。
 */
export function MultiQuoteSlot({
  drafts,
  mentions,
  flashId,
  onChange,
  onMentionsChange,
  onFocusEditor,
  onSubmit,
  onCleared
}: {
  drafts: QuoteDraft[];
  mentions: WorkstreamMention[];
  flashId?: string;
  onChange(next: QuoteDraft[]): void;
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
    for (const el of replyRefs.current.values()) autosize(el);
  }, [drafts, collapsed]);

  if (!drafts.length && !mentions.length) return null;
  const replied = drafts.filter(item => item.reply.trim()).length;

  const update = (id: string, patch: Partial<QuoteDraft>) => onChange(drafts.map(item => item.id === id ? { ...item, ...patch } : item));
  const remove = (id: string) => onChange(drafts.filter(item => item.id !== id));

  const onReplyKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>, index: number, id: string) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      onSubmit();
      return;
    }
    if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      onChange(moveQuoteDraft(drafts, id, event.key === 'ArrowUp' ? -1 : 1));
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
          {(drafts.length >= 2 || collapsed || isPhoneShell) && (
            <div className={`mb-0.5 flex items-center gap-1 pr-0.5 text-[12.5px] text-zinc-400 ${isPhoneShell ? 'h-8' : 'h-6 text-[12px]'}`}>
              <button
                type="button"
                data-testid="multi-quote-toggle"
                aria-expanded={!collapsed}
                onClick={() => setCollapsed(value => !value)}
                className={`inline-flex items-center gap-1 rounded px-0.5 tabular-nums text-zinc-500 hover:text-zinc-800 ${isPhoneShell ? 'h-8' : ''}`}
              >
                {collapsed ? <ChevronRight size={13}/> : <ChevronDown size={13}/>}
                <span>{L(`${drafts.length} 段引用`, `${drafts.length} quotes`)}{replied ? L(` · ${replied} 条批注`, ` · ${replied} notes`) : ''}</span>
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
              className={`-mx-1 max-h-[228px] overflow-y-auto px-1 pb-0.5 ${drafts.length > 3 ? 'ui-scroll-fade pb-3' : ''}`}
            >
              {drafts.map((draft, index) => {
                const editing = editingId === draft.id;
                const dropBelow = dragId ? drafts.findIndex(item => item.id === dragId) < index : false;
                return (
                  <div
                    key={draft.id}
                    data-testid="multi-quote-row"
                    data-quote-id={draft.id}
                    onDragOver={event => { if (dragId) { event.preventDefault(); setOverId(draft.id); } }}
                    onDragLeave={() => setOverId(current => current === draft.id ? undefined : current)}
                    onDrop={event => {
                      event.preventDefault();
                      if (dragId) onChange(reorderQuoteDraft(drafts, dragId, draft.id));
                      setDragId(undefined);
                      setOverId(undefined);
                    }}
                    className={`group/quote relative grid grid-cols-[16px_minmax(0,1fr)_auto] gap-x-2 rounded-lg px-1 pb-0.5 pt-1 transition-colors hover:bg-zinc-50 focus-within:bg-zinc-50 ${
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
                      className="flex h-[18px] cursor-grab select-none items-center justify-center pt-0.5 text-[11px] tabular-nums text-zinc-400"
                    >
                      <span className="group-hover/quote:hidden">{index + 1}</span>
                      <GripVertical size={12} className="hidden group-hover/quote:block"/>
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
                        className={`min-w-0 border-l-2 pl-2 text-left text-[13px] leading-[1.55] ${isPhoneShell ? 'border-zinc-400 text-zinc-700' : 'border-zinc-300 text-zinc-500'}`}
                      >
                        <span className="line-clamp-1 whitespace-pre-wrap break-words group-focus-within/quote:line-clamp-3">{draft.excerpt}</span>
                      </button>
                    )}
                    <span className={`relative flex items-start justify-end ${isPhoneShell ? 'h-8 min-w-[34px]' : 'h-[22px] min-w-[72px]'}`}>
                      {!isPhoneShell && draft.label && (
                        <span className="whitespace-nowrap text-[11px] leading-[22px] text-zinc-400 transition-opacity group-focus-within/quote:opacity-0 group-hover/quote:opacity-0 max-sm:hidden">
                          {draft.label}
                        </span>
                      )}
                      {isPhoneShell ? (
                        <button
                          type="button"
                          aria-label={L('移除引用', 'Remove quote')}
                          onClick={() => remove(draft.id)}
                          className="grid h-8 w-8 place-items-center rounded-lg text-zinc-400 active:bg-zinc-200/70"
                        >
                          <X size={15}/>
                        </button>
                      ) : (
                        <span className="pointer-events-none absolute -right-0.5 -top-px flex opacity-0 transition-opacity group-focus-within/quote:pointer-events-auto group-focus-within/quote:opacity-100 group-hover/quote:pointer-events-auto group-hover/quote:opacity-100 max-sm:pointer-events-auto max-sm:opacity-100">
                          <QuoteTool label={L('上移', 'Move up')} disabled={index === 0} onClick={() => onChange(moveQuoteDraft(drafts, draft.id, -1))}><ArrowUp size={13}/></QuoteTool>
                          <QuoteTool label={L('下移', 'Move down')} disabled={index === drafts.length - 1} onClick={() => onChange(moveQuoteDraft(drafts, draft.id, 1))}><ArrowDown size={13}/></QuoteTool>
                          <QuoteTool label={L('裁剪原文', 'Trim quote')} onClick={() => setEditingId(draft.id)}><Pencil size={12}/></QuoteTool>
                          <QuoteTool label={L('移除引用', 'Remove quote')} onClick={() => remove(draft.id)}><X size={13}/></QuoteTool>
                        </span>
                      )}
                    </span>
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

function QuoteTool({ label, disabled, onClick, children }: { label: string; disabled?: boolean; onClick(): void; children: React.ReactNode }) {
  return (
    <HoverTooltip content={label}>
      <button
        type="button"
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
