import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { useEventListener, useMemoizedFn } from 'ahooks';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUpRight, Columns3, LoaderCircle, PawPrint, Send, Settings2, Trash2, X, Zap } from 'lucide-react';
import { api, type AssistantDraft, type AssistantTask } from '../api';
import { ArchiveShelf } from './ArchiveShelf';
import { Kitten } from './Kitten';
import { StickyNote } from './StickyNote';
import { countNotes, groupNotes, type NoteCounts, type NoteFilter } from './companion-model';
import { prefersReducedMotion, springEasing } from './effects';
import { useAssistantState, useCompanion, useCompanionNav } from './useCompanion';
import { useCompanionStore, type DrawerScope } from './companion-store';
import { HoverTooltip } from '../HoverTooltip';
import { sessionLabel } from '../session-groups';
import { bi, useBi } from '../i18n';

const FILTERS: Array<{ key: NoteFilter; label: string; count(counts: NoteCounts): number; hot?(counts: NoteCounts): boolean }> = [
  { key: 'all', get label() { return bi("全部", "All"); }, count: counts => counts.open + counts.closed },
  // 计划卡和「需要你」同栏展示，但不报红：只有真正卡住的事才点亮。
  { key: 'needs_user', get label() { return bi("需要你", "Needs You"); }, count: counts => counts.needsUser + counts.planned, hot: counts => counts.needsUser > 0 },
  { key: 'review', get label() { return bi("待验收", "Review"); }, count: counts => counts.review },
  { key: 'running', get label() { return bi("进行中", "Running"); }, count: counts => counts.running },
  { key: 'closed', get label() { return bi("已完成", "Done"); }, count: counts => counts.closed }
];

const draftChannelLabel: Record<AssistantDraft['channel'], string> = { get github_comment() { return bi("GitHub 评论", "GitHub Comment"); }, get lark_reply() { return bi("飞书回复", "Lark Reply"); } };

/**
 * FLIP：每次提交后记下每张便签相对滚动内容的位置；下次布局变了（展开、切换过滤、
 * 状态变化挪到别的分区），新位置的便签先瞬移回旧位置再弹簧滑过去。
 * 动的是外层 slot，里层便签自己的倾斜 transform 不受影响。
 */
function useFlip(container: RefObject<HTMLElement | null>, signature: string) {
  const last = useRef(new Map<string, { x: number; y: number }>());
  useLayoutEffect(() => {
    const root = container.current;
    if (!root) return;
    const origin = root.getBoundingClientRect();
    const elements = [...root.querySelectorAll<HTMLElement>('[data-flip-id]')];
    const next = new Map<string, { x: number; y: number }>();
    for (const element of elements) {
      const rect = element.getBoundingClientRect();
      next.set(element.dataset.flipId!, { x: rect.left - origin.left, y: rect.top - origin.top + root.scrollTop });
    }
    if (!prefersReducedMotion() && last.current.size) {
      const easing = springEasing('soft');
      for (const element of elements) {
        const before = last.current.get(element.dataset.flipId!);
        const after = next.get(element.dataset.flipId!);
        if (!before || !after) continue;
        const dx = before.x - after.x;
        const dy = before.y - after.y;
        if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
        element.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'translate(0, 0)' }], { duration: 560, easing });
      }
    }
    last.current = next;
  }, [container, signature]);
}

/** 过滤条的滑块：量出当前项的位置和宽度，交给 CSS 变量做弹簧过渡。 */
function useFilterPill(container: RefObject<HTMLDivElement | null>, active: string, signature: string) {
  useLayoutEffect(() => {
    const root = container.current;
    const chip = root?.querySelector<HTMLElement>(`[data-filter="${active}"]`);
    if (!root || !chip) return;
    root.style.setProperty('--pill-x', `${chip.offsetLeft - 3}px`);
    root.style.setProperty('--pill-w', `${chip.offsetWidth}px`);
  }, [container, active, signature]);
}

function DraftCard({ draft }: { draft: AssistantDraft }) {
  const L = useBi();
  const qc = useQueryClient();
  const refresh = () => void qc.invalidateQueries({ queryKey: ['assistant-state'] });
  const send = useMutation({ mutationFn: () => api.assistantSendDraft(draft.id), onSuccess: refresh });
  const discard = useMutation({ mutationFn: () => api.assistantDiscardDraft(draft.id), onSuccess: refresh });
  const busy = send.isPending || discard.isPending;
  const error = send.error ?? discard.error;
  return <div className="ui-note-slot" data-flip-id={draft.id} data-expanded="">
    <article className="ui-note ui-note-paper-review" aria-label={L(`待确认的${draftChannelLabel[draft.channel]}`, `Pending ${draftChannelLabel[draft.channel]}`)}>
      <span className="ui-note-tape" aria-hidden="true"/>
      <div className="flex flex-col gap-1.5 px-3 pb-2 pt-3.5">
        <span className="ui-note-status ui-note-ink"><span className="ui-note-dot"/>{draftChannelLabel[draft.channel]}{L("草稿 · 等你确认", "Draft · Awaiting Approval")}</span>
        <span className="truncate font-mono text-[11.5px] text-zinc-500" title={draft.target}>{draft.target}</span>
        <p className="max-h-28 overflow-y-auto whitespace-pre-wrap break-words text-[12.5px] leading-5 text-zinc-800">{draft.body}</p>
        {draft.lastError && <p className="text-[11.5px] text-red-600">{L("上次发送失败：", "Last send failed: ")}{draft.lastError}</p>}
        {error && <p className="text-[11.5px] text-red-600">{error.message}</p>}
      </div>
      <div className="ui-note-actions">
        <HoverTooltip content={L("确认并发送这条草稿", "Approve and send this draft")} side="top">
          <button type="button" className="ui-note-action" data-primary="" disabled={busy} onClick={() => send.mutate()} aria-label={L("发送草稿", "Send draft")}>{send.isPending ? <LoaderCircle size={12} className="animate-spin"/> : <Send size={12}/>}<span className="ui-note-action-text">{L("发送", "Send")}</span></button>
        </HoverTooltip>
        <HoverTooltip content={L("丢弃这条草稿", "Discard this draft")} side="top">
          <button type="button" className="ui-note-action" data-danger="" disabled={busy} onClick={() => discard.mutate()} aria-label={L("丢弃草稿", "Discard draft")}>{discard.isPending ? <LoaderCircle size={12} className="animate-spin"/> : <Trash2 size={12}/>}<span className="ui-note-action-text">{L("丢弃", "Discard")}</span></button>
        </HoverTooltip>
      </div>
    </article>
  </div>;
}

function DrawerBody({
  scope,
  tasks,
  filter,
  expandedId,
  onToggle,
  highlight,
  now,
  ownerTitleBySessionId
}: {
  scope: DrawerScope;
  tasks: AssistantTask[];
  filter: NoteFilter;
  expandedId?: string;
  onToggle(id: string): void;
  highlight?: { taskId: string; nonce: number };
  now: number;
  ownerTitleBySessionId: ReadonlyMap<string, string>;
}) {
  const L = useBi();
  const info = useCompanion();
  const nav = useCompanionNav();
  const drafts = useAssistantState().data?.drafts;
  const agents = useQuery({ queryKey: ['agents'], queryFn: () => api.agents(), staleTime: 60_000 }).data;
  const scroller = useRef<HTMLDivElement>(null);
  const isMainScope = scope.kind === 'main';
  const sections = useMemo(() => groupNotes(tasks, filter), [tasks, filter]);
  const pendingDrafts = useMemo(
    () => (isMainScope ? (drafts ?? []).filter(draft => draft.state === 'pending') : []),
    [drafts, isMainScope]
  );
  const showDrafts = pendingDrafts.length > 0 && (filter === 'all' || filter === 'needs_user');
  const signature = `${scope.kind}:${scope.kind === 'session' ? scope.sessionId : ''}|${filter}|${expandedId ?? ''}|${sections.map(section => `${section.key}:${section.tasks.map(task => task.id).join(',')}`).join(';')}|${pendingDrafts.length}`;
  useFlip(scroller, signature);

  let index = 0;
  const empty = !sections.some(section => section.tasks.length) && !showDrafts;
  const showAdoptPrompt = isMainScope && !info.adopted;
  return <div ref={scroller} className="ui-drawer-body">
    {showAdoptPrompt ? <div className="flex flex-col items-center px-6 pb-6 pt-10 text-center">
      <Kitten size={72} mood="curious"/>
      <p className="mt-3 text-[14px] font-semibold text-zinc-800">{L("还没有小猫帮你记便签", "No Companion adopted yet")}</p>
      <p className="mt-1 text-[12.5px] leading-5 text-zinc-500">{L("认领一只小猫当主会话，它派出去的活都会贴在这里。", "Adopt a Companion as your main session; every delegated task appears here as a sticky note.")}</p>
      <button type="button" onClick={() => { useCompanionStore.getState().closeDrawer(); nav.goAdopt(); }} className="mt-4 inline-flex h-9 items-center gap-1.5 rounded-full bg-zinc-900 px-4 text-[13px] font-medium text-white transition-transform hover:bg-zinc-700 active:scale-95"><PawPrint size={14}/>{L("去认领", "Adopt")}</button>
    </div> : empty ? <div className="flex flex-col items-center px-6 pb-6 pt-10 text-center">
      {isMainScope ? (
        <Kitten size={68} mood={filter === 'all' ? 'sleepy' : 'idle'} stage={info.stage} collar/>
      ) : (
        <span className="grid h-14 w-14 place-items-center rounded-2xl border border-sky-200 bg-sky-50 text-sky-600 dark:text-sky-300">
          <Zap size={24}/>
        </span>
      )}
      <p className="mt-3 text-[14px] font-semibold text-zinc-800">{filter === 'all' ? L("一张便签都还没有", "No sticky notes yet") : filter === 'needs_user' ? L("没有需要你点头的事", "Nothing needs your approval") : L("这一栏是空的", "This filter is empty")}</p>
      <p className="mt-1 max-w-[260px] text-[12.5px] leading-5 text-zinc-500">
        {!isMainScope
          ? (filter === 'all'
              ? L("本会话开启 SuperAgent 模式后派出的子任务便签会实时贴在这里。", "Side tasks dispatched by this SuperAgent session will appear here in real time.")
              : L("换个分类看看吧。", "Try switching to another filter."))
          : filter === 'all'
            ? L(`跟${info.name}说说要做的事，它会拆成便签派出去，做完帮你验收。`, `Tell ${info.name} what you need — it will dispatch tasks and review the results.`)
            : filter === 'needs_user'
              ? L(`${info.name}拿不准的事、写好等你点头的计划会贴到这里。`, `Questions and plans from ${info.name} awaiting your sign-off will appear here.`)
              : L("换个分类看看吧。", "Try switching to another filter.")}
      </p>
      {isMainScope && filter === 'all' && <button type="button" onClick={() => { useCompanionStore.getState().closeDrawer(); nav.openMain(); }} className="mt-4 inline-flex h-9 items-center gap-1.5 rounded-full bg-zinc-900 px-4 text-[13px] font-medium text-white transition-transform hover:bg-zinc-700 active:scale-95"><PawPrint size={14}/>{L("和", "Chat with ")}{info.name}{L("聊聊", "")}</button>}
    </div> : <>
      {showDrafts && <section className="ui-drawer-section">
        <h3 className="ui-drawer-section-title">{L("待你确认的草稿 ·", "Drafts awaiting approval ·")} {pendingDrafts.length}</h3>
        <div className="ui-note-grid">{pendingDrafts.map(draft => <DraftCard key={draft.id} draft={draft}/>)}</div>
      </section>}
      {sections.map(section => <section key={section.key} className="ui-drawer-section">
        <h3 className="ui-drawer-section-title">{section.label} · {section.tasks.length}</h3>
        {section.tasks.length ? <div className="ui-note-grid">
          {section.tasks.map(task => (
            <StickyNote
              key={task.id}
              task={task}
              index={index++}
              expanded={expandedId === task.id}
              highlightNonce={highlight?.taskId === task.id ? highlight.nonce : undefined}
              kittenName={info.name}
              ownerLabel={task.ownerSessionId ? ownerTitleBySessionId.get(task.ownerSessionId) : undefined}
              showOwnerBadge={scope.kind === 'all'}
              agent={agents?.find(agent => agent.id === task.agentId)}
              now={now}
              onToggle={onToggle}
            />
          ))}
        </div> : <p className="px-1 text-[12px] text-zinc-400">{L("这一栏是空的。", "This tab is empty.")}</p>}
      </section>)}
    </>}
    {isMainScope && info.adopted && (filter === 'all' || filter === 'closed') && <ArchiveShelf/>}
  </div>;
}

/**
 * 便签抽屉：从右边划出来的一面便签墙。
 *
 * 按「需要你 → 待验收 → 进行中 → 已完成」分区，顶上一排过滤（滑块弹簧跟随），
 * 打开时便签从上往下依次落下；点便签原地展开，其余便签用 FLIP 让开。
 * 关掉：点遮罩、按 Esc、点 ×、或在触屏上往右一划。
 */
export function StickyDrawer() {
  const L = useBi();
  const open = useCompanionStore(store => store.drawerOpen);
  const nonce = useCompanionStore(store => store.drawerNonce);
  const scope = useCompanionStore(store => store.drawerScope);
  const filter = useCompanionStore(store => store.filter);
  const highlight = useCompanionStore(store => store.highlight);
  const info = useCompanion();
  const nav = useCompanionNav();
  const sessions = useQuery({ queryKey: ['sessions'], queryFn: api.sessions, staleTime: 10_000, enabled: open }).data;
  const agents = useQuery({ queryKey: ['agents'], queryFn: () => api.agents(), staleTime: 60_000, enabled: open }).data;
  const [expandedId, setExpandedId] = useState<string>();
  const [now, setNow] = useState(() => Date.now());
  const [dragging, setDragging] = useState(false);
  const [lastSessionScope, setLastSessionScope] = useState<{ sessionId: string; title?: string }>();
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const filterRef = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const swipe = useRef<{ id: number; x: number; y: number; mode?: 'swipe' | 'scroll'; dx: number } | undefined>(undefined);
  const close = useMemoizedFn(() => useCompanionStore.getState().closeDrawer());

  useEffect(() => {
    if (scope.kind === 'session') setLastSessionScope({ sessionId: scope.sessionId, title: scope.title });
  }, [scope]);

  const ownerTitleBySessionId = useMemo(() => {
    const map = new Map<string, string>();
    const agentNames = new Map((agents ?? []).map(a => [a.id, a.name]));
    for (const s of sessions ?? []) {
      if (s.id === info.mainId) map.set(s.id, info.name);
      else map.set(s.id, sessionLabel(s, agentNames.get(s.agentId)));
    }
    return map;
  }, [sessions, agents, info.mainId, info.name]);

  const isMainScope = scope.kind === 'main';
  const isSessionScope = scope.kind === 'session';
  const isAllScope = scope.kind === 'all';
  const scopedTasks = useMemo(() => {
    if (scope.kind === 'session') return info.allTasks.filter(task => task.ownerSessionId === scope.sessionId);
    if (scope.kind === 'all') return info.allTasks;
    return info.tasks;
  }, [scope, info.allTasks, info.tasks]);
  const hasNonMainTasks = useMemo(
    () => info.allTasks.some(task => task.ownerSessionId && task.ownerSessionId !== info.mainId),
    [info.allTasks, info.mainId]
  );
  const counts = useMemo(() => (isMainScope ? info.counts : countNotes(scopedTasks)), [isMainScope, info.counts, scopedTasks]);
  const canViewContent = !isMainScope || info.adopted;

  useFilterPill(filterRef, filter, `${nonce}|${scope.kind}|${canViewContent}|${counts.open}|${counts.closed}|${counts.needsUser}|${counts.planned}|${counts.review}|${counts.running}`);

  // 被定位的便签自动展开；每次打开抽屉都从收起开始。
  useEffect(() => { if (highlight) setExpandedId(highlight.taskId); }, [highlight]);
  useEffect(() => {
    if (open) {
      returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setNow(Date.now());
      const timer = window.setTimeout(() => closeRef.current?.focus({ preventScroll: true }), 80);
      const tick = window.setInterval(() => setNow(Date.now()), 30_000);
      return () => { window.clearTimeout(timer); window.clearInterval(tick); };
    }
    setExpandedId(undefined);
    returnFocus.current?.focus?.({ preventScroll: true });
    returnFocus.current = null;
  }, [open]);
  useEffect(() => { if (!open) useCompanionStore.setState({ highlight: undefined }); }, [open]);
  useEventListener('keydown', (event: KeyboardEvent) => { if (event.key === 'Escape') { event.stopPropagation(); close(); } }, { target: () => window, enable: open });

  const toggleNote = useMemoizedFn((id: string) => setExpandedId(current => current === id ? undefined : id));

  // 触屏往右划关掉；纵向滑动照常滚动列表。
  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType === 'mouse') return;
    swipe.current = { id: event.pointerId, x: event.clientX, y: event.clientY, dx: 0 };
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const current = swipe.current;
    if (!current || current.id !== event.pointerId || current.mode === 'scroll') return;
    const dx = event.clientX - current.x;
    const dy = event.clientY - current.y;
    if (!current.mode) {
      if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) { current.mode = 'scroll'; return; }
      if (dx < 12 || Math.abs(dx) < Math.abs(dy) * 1.4) return;
      current.mode = 'swipe';
      panelRef.current?.setPointerCapture(event.pointerId);
      setDragging(true);
    }
    current.dx = Math.max(0, dx);
    rootRef.current?.style.setProperty('--drawer-drag', `${current.dx}px`);
  };
  const onPointerEnd = (event: ReactPointerEvent<HTMLElement>) => {
    const current = swipe.current;
    if (!current || current.id !== event.pointerId) return;
    swipe.current = undefined;
    if (current.mode !== 'swipe') return;
    setDragging(false);
    rootRef.current?.style.removeProperty('--drawer-drag');
    if (current.dx > 90) close();
  };

  // 第一次打开之前不建 DOM。
  if (!nonce) return null;
  const sessionScopeTitle = scope.kind === 'session'
    ? (scope.title || ownerTitleBySessionId.get(scope.sessionId) || L("当前会话", "Current Session"))
    : undefined;
  const drawerTitle = isSessionScope
    ? L(`${sessionScopeTitle} · 便签`, `${sessionScopeTitle} · Notes`)
    : isAllScope
      ? L("全部编排便签", "All Orchestrated Notes")
      : (info.adopted ? L(`${info.name}的便签`, `${info.name}'s Notes`) : L("便签", "Notes"));
  const summary = [
    counts.needsUser ? L(`${counts.needsUser} 件需要你`, `${counts.needsUser} need you`) : '',
    counts.planned ? L(`${counts.planned} 张计划等你点头`, `${counts.planned} plan(s) pending`) : '',
    counts.running ? L(`${counts.running} 张进行中`, `${counts.running} running`) : '',
    counts.review ? L(`${counts.review} 张待验收`, `${counts.review} in review`) : '',
    !counts.open && counts.closed ? L(`${counts.closed} 张已完成`, `${counts.closed} done`) : ''
  ].filter(Boolean).join(' · ') || (canViewContent ? L("还没有便签", "No notes yet") : L("还没有认领小猫", "No Companion yet"));
  const showScopeBar = isSessionScope || isAllScope || hasNonMainTasks;

  return <div ref={rootRef} className="ui-drawer-root" data-open={open || undefined} data-dragging={dragging || undefined} data-drawer-scope={scope.kind} inert={!open} aria-hidden={!open}>
    <div className="ui-drawer-backdrop" onClick={close}/>
    <aside ref={panelRef} role="dialog" aria-modal="true" aria-label={drawerTitle} className="ui-drawer" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerEnd} onPointerCancel={onPointerEnd}>
      <div key={`head-${nonce}`} className="ui-drawer-head">
        {isMainScope ? (
          <span className="ui-companion-avatar ui-cat-hover-host"><Kitten variant="face" size={30} mood={info.adopted ? info.mood : 'curious'} stage={info.adopted ? info.stage : undefined} collar={info.adopted} interactive={false}/></span>
        ) : (
          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl border border-sky-200 bg-sky-50 text-sky-600 dark:text-sky-300">
            <Zap size={16}/>
          </span>
        )}
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[15px] font-semibold tracking-[-.01em] text-zinc-900">{drawerTitle}</h2>
          <p className="truncate text-[12px] text-zinc-500">{summary}</p>
        </div>
        <HoverTooltip content={L("打开任务看板视图", "Open Kanban board view")} side="bottom" align="end">
          <button
            type="button"
            onClick={() => { close(); nav.openBoard(); }}
            aria-label={L("打开看板", "Open board")}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2 text-[11.5px] font-medium text-zinc-600 transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900"
          >
            <Columns3 size={12}/>
            <span>{L("看板", "Board")}</span>
            <ArrowUpRight size={11} className="text-zinc-400"/>
          </button>
        </HoverTooltip>
        <HoverTooltip content={L("收起便签（Esc）", "Close drawer (Esc)")} side="bottom" align="end" hoverOnly>
          <button ref={closeRef} type="button" onClick={close} aria-label={L("收起便签", "Close drawer")} className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-200/60 hover:text-zinc-900"><X size={16}/></button>
        </HoverTooltip>
      </div>
      {showScopeBar && (
        <div className="flex items-center gap-1 border-b border-zinc-100 px-3.5 py-1.5 text-[11.5px]" role="tablist" aria-label={L("便签归属范围", "Sticky note scope")}>
          {lastSessionScope && (
            <button
              type="button"
              role="tab"
              aria-selected={isSessionScope}
              data-testid="drawer-scope-session"
              onClick={() => useCompanionStore.getState().setDrawerScope({ kind: 'session', sessionId: lastSessionScope.sessionId, title: lastSessionScope.title })}
              className={`inline-flex h-6 items-center gap-1 rounded-md px-2 font-medium transition-colors ${
                isSessionScope
                  ? 'bg-sky-50 text-sky-700 ring-1 ring-sky-200 dark:text-sky-300'
                  : 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800'
              }`}
            >
              <Zap size={11}/>
              <span>{L("仅本会话", "This Session")}</span>
            </button>
          )}
          {info.adopted && (
            <button
              type="button"
              role="tab"
              aria-selected={isMainScope}
              data-testid="drawer-scope-main"
              onClick={() => useCompanionStore.getState().setDrawerScope({ kind: 'main' })}
              className={`inline-flex h-6 items-center gap-1 rounded-md px-2 font-medium transition-colors ${
                isMainScope
                  ? 'bg-amber-50 text-amber-800 ring-1 ring-amber-200'
                  : 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800'
              }`}
            >
              <PawPrint size={11}/>
              <span>{info.name}</span>
            </button>
          )}
          <button
            type="button"
            role="tab"
            aria-selected={isAllScope}
            data-testid="drawer-scope-all"
            onClick={() => useCompanionStore.getState().setDrawerScope({ kind: 'all' })}
            className={`inline-flex h-6 items-center gap-1 rounded-md px-2 font-medium transition-colors ${
              isAllScope
                ? 'bg-zinc-900 text-white'
                : 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800'
            }`}
          >
            <span>{L("全部便签", "All Notes")}</span>
            <span className="tabular-nums opacity-75">{info.allTasks.length}</span>
          </button>
        </div>
      )}
      {canViewContent && <div key={`filter-${nonce}-${scope.kind}`} ref={filterRef} className="ui-filter" role="toolbar" aria-label={L("按状态筛选便签", "Filter sticky notes by status")}>
        <span className="ui-filter-pill" aria-hidden="true"/>
        {FILTERS.map(item => {
          const count = item.count(counts);
          return <button key={item.key} type="button" data-filter={item.key} aria-pressed={filter === item.key} data-hot={item.hot?.(counts) ? '' : undefined} onClick={() => { useCompanionStore.getState().setFilter(item.key); setExpandedId(undefined); }} className="ui-filter-chip">{item.label}{count > 0 && <span className="ui-filter-count">{count}</span>}</button>;
        })}
      </div>}
      <DrawerBody key={`${nonce}-${scope.kind}-${scope.kind === 'session' ? scope.sessionId : ''}`} scope={scope} tasks={scopedTasks} filter={filter} expandedId={expandedId} onToggle={toggleNote} highlight={highlight} now={now} ownerTitleBySessionId={ownerTitleBySessionId}/>
      {isMainScope && info.adopted && <div className="ui-drawer-foot">
        <HoverTooltip content={L("配置小猫督办、验收与交接设置", "Configure companion supervision, review & handover settings")} side="top" align="start">
          <button type="button" onClick={() => { close(); nav.openSettings(); }} aria-label={L("督办设置", "Companion Settings")} className="inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[12.5px] text-zinc-500 transition-colors hover:bg-zinc-200/60 hover:text-zinc-900"><Settings2 size={14}/>{L("督办设置", "Companion Settings")}</button>
        </HoverTooltip>
        <HoverTooltip content={L(`回到主会话和${info.name}对话`, `Return to main session to chat with ${info.name}`)} side="top" align="end">
          <button type="button" onClick={() => { close(); nav.openMain(); }} className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-full bg-zinc-900 px-3.5 text-[12.5px] font-medium text-white transition-[background-color,transform] hover:bg-zinc-700 active:scale-95"><PawPrint size={13}/>{L("和", "Chat with ")}{info.name}{L("聊聊", "")}</button>
        </HoverTooltip>
      </div>}
    </aside>
  </div>;
}
