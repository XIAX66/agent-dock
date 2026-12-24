import { memo, useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Check, ChevronUp, Clock, Copy, ExternalLink, Fingerprint, Hourglass, ListChecks, LoaderCircle, MessageCircleHeart, PanelRightOpen, PawPrint, PencilLine, Play, RotateCcw, Server, Trash2, Unlink, X, Zap } from 'lucide-react';
import { api, type Agent, type AssistantReview, type AssistantTask } from '../api';
import { AgentIcon } from '../AgentIcon';
import { useContextMenuTrigger, type ContextMenuEntry } from '../context-menu';
import { copyText } from '../session-context-menu';
import { elapsedText, resolveElapsed } from '../elapsed';
import { workspaceLabel } from '../session-groups';
import { useElapsedNow } from '../useElapsedNow';
import { useDockStore } from '../store';
import { formatWaitingAge, isSafeHttpUrl, noteTilt, noteTone, noteToneLabel, resolveTaskWaitingMs, sinceLabel, tapeTilt, taskDisplayTitle } from './companion-model';
import { burst, prefersReducedMotion } from './effects';
import { useCompanion, useCompanionNav } from './useCompanion';
import { useCompanionStore } from './companion-store';
import { HoverTooltip } from '../HoverTooltip';
import type { Locale } from '@agent-dock/agent-dock-shared';
import { bi, useBi, useLocale } from '../i18n';

const verdictLabel: Record<AssistantReview['verdict'], string> = { get accepted() { return bi("验收通过", "Approved"); }, get rework() { return bi("打回返工", "Rework"); }, get needs_user() { return bi("需要你拍板", "Needs Input"); }, get cancelled() { return bi("已取消", "Cancelled"); } };

/** 完成标准逐条对上最近一次验收的勾选结果：先按原文匹配，对不上再按顺序。 */
function checksFor(task: AssistantTask, review?: AssistantReview) {
  // 验收通过但没逐条打勾（主会话常常只给结论）：通过就意味着每条标准都满足了。
  const accepted = review ? review.verdict === 'accepted' : task.state === 'closed' && task.outcome === 'accepted';
  return task.doneWhen.map((criterion, index) => {
    const check = review?.checks.find(item => item.criterion.trim() === criterion.trim()) ?? review?.checks[index];
    return { criterion, met: check?.met ?? (accepted ? true : undefined), evidence: check?.evidence };
  });
}

/** 构造便签右键菜单项（纯函数，保证与底部操作栏的顺序和文案严格同步，便于单测验证）。 */
export function buildStickyNoteContextMenuEntries(params: {
  task: Pick<AssistantTask, 'id' | 'sessionId' | 'plan' | 'adopted'>;
  closed: boolean;
  displayTitle: string;
  isNonMainOwner: boolean;
  effectiveOwnerName: string;
  kittenName: string;
  locale: Locale;
  startPending: boolean;
  releasePending: boolean;
  cancelPending: boolean;
  onAsk(): void;
  onOpenPane(): void;
  onOpenPrimary(): void;
  onStart(): void;
  onRelease(): void;
  onCancel(): void;
}): ContextMenuEntry[] {
  const {
    task,
    closed,
    displayTitle,
    isNonMainOwner,
    effectiveOwnerName,
    kittenName,
    locale,
    startPending,
    releasePending,
    cancelPending,
    onAsk,
    onOpenPane,
    onOpenPrimary,
    onStart,
    onRelease,
    onCancel
  } = params;

  const entries: ContextMenuEntry[] = [
    {
      kind: 'item',
      id: 'note-ask-owner',
      testId: 'cm-note-ask',
      label: isNonMainOwner
        ? bi(`问问${effectiveOwnerName}`, `Ask ${effectiveOwnerName}`, locale)
        : bi(`问问${kittenName}`, `Ask ${kittenName}`, locale),
      icon: MessageCircleHeart,
      onSelect: onAsk
    }
  ];

  if (task.sessionId) {
    entries.push(
      {
        kind: 'item',
        id: 'note-open-pane',
        testId: 'cm-note-open-pane',
        label: bi('侧边打开（右侧副屏）', 'Open in Side Pane (Right)', locale),
        icon: PanelRightOpen,
        onSelect: onOpenPane
      },
      {
        kind: 'item',
        id: 'note-open-session',
        testId: 'cm-note-open',
        label: bi('跳转打开（切换主视图）', 'Jump to Session (Main View)', locale),
        icon: ExternalLink,
        onSelect: onOpenPrimary
      }
    );
  }

  if (task.plan && !closed) {
    entries.push({
      kind: 'item',
      id: 'note-start-plan',
      testId: 'cm-note-start',
      label: bi('按计划开工', 'Start Plan', locale),
      icon: Play,
      disabled: startPending,
      onSelect: onStart
    });
  }

  entries.push(
    { kind: 'separator' },
    {
      kind: 'item',
      id: 'note-copy-title',
      testId: 'cm-note-copy-title',
      label: bi('复制便签标题', 'Copy Note Title', locale),
      icon: Copy,
      keepOpen: true,
      onSelect: async ctx => {
        const res = await copyText(displayTitle);
        if (res.ok) {
          ctx.notify(bi('已复制便签标题', 'Copied note title', locale), 'success');
          ctx.close();
          return;
        }
        ctx.showManualCopy(bi('复制便签标题', 'Copy Note Title', locale), displayTitle);
      }
    },
    {
      kind: 'item',
      id: 'note-copy-id',
      testId: 'cm-note-copy-id',
      label: bi('复制便签 ID', 'Copy Note ID', locale),
      icon: Fingerprint,
      keepOpen: true,
      onSelect: async ctx => {
        const res = await copyText(task.id);
        if (res.ok) {
          ctx.notify(bi('已复制便签 ID', 'Copied note ID', locale), 'success');
          ctx.close();
          return;
        }
        ctx.showManualCopy(bi('复制便签 ID', 'Copy Note ID', locale), task.id);
      }
    }
  );

  if ((task.adopted && task.sessionId) || !closed) {
    entries.push({ kind: 'separator' });
    if (task.adopted && task.sessionId) {
      entries.push({
        kind: 'item',
        id: 'note-release',
        testId: 'cm-note-release',
        label: bi('解除小猫接管', 'Release from Companion', locale),
        icon: Unlink,
        disabled: releasePending,
        onSelect: onRelease
      });
    }
    if (!closed) {
      entries.push({
        kind: 'item',
        id: 'note-cancel',
        testId: 'cm-note-cancel',
        label: bi('取消便签', 'Cancel Note', locale),
        icon: Trash2,
        danger: true,
        disabled: cancelPending,
        onSelect: onCancel
      });
    }
  }

  return entries;
}

/**
 * 一张便签 = 主会话派出去的一件事。
 *
 * 纸色跟状态走（进行中暖黄、待验收浅蓝、需要你浅橙、计划是铅笔虚线框、完成薄荷绿），
 * 每张按 id 稳定地歪一点、顶上贴一截胶带、右下角折一个角。悬停时拿起来摆正、露出工具条；
 * 点一下展开成整行，看完成标准的验收勾选、最近一次验收意见，并优先引导回到主会话沟通，
 * 也可在右侧副屏侧边打开或直接跳转打开对应会话。
 * 状态变成「已验收」时盖一个章并撒一把彩纸；被定位（从督办提示、气泡点过来）时闪一圈。
 */
export const StickyNote = memo(function StickyNote({ task, index, expanded, highlightNonce, kittenName, ownerLabel, showOwnerBadge = false, agent, now, onToggle }: {
  task: AssistantTask;
  index: number;
  expanded: boolean;
  highlightNonce?: number;
  kittenName: string;
  ownerLabel?: string;
  showOwnerBadge?: boolean;
  agent?: Agent;
  now: number;
  onToggle(id: string): void;
}) {
  const L = useBi();
  const locale = useLocale();
  const qc = useQueryClient();
  const nav = useCompanionNav();
  const companion = useCompanion();
  const ancestorIds = companion.lifecycle?.ancestorSessionIds;
  const isNonMainOwner = Boolean(
    task.ownerSessionId
    && task.ownerSessionId !== companion.mainId
    && !ancestorIds?.includes(task.ownerSessionId)
  );
  const effectiveOwnerName = isNonMainOwner ? (ownerLabel || L("调度会话", "Orchestrator")) : kittenName;
  const article = useRef<HTMLElement>(null);
  const ring = useRef<HTMLSpanElement>(null);
  const tone = noteTone(task);
  const closed = task.state === 'closed';
  const displayTitle = taskDisplayTitle(task);
  const hasDistinctStage = Boolean(task.stageTitle?.trim() && task.stageTitle.trim() !== task.title);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [confirmRelease, setConfirmRelease] = useState(false);
  const [freshStamp, setFreshStamp] = useState(false);
  const [editingStage, setEditingStage] = useState(false);
  const [stageDraft, setStageDraft] = useState(task.stageTitle ?? '');
  const previousState = useRef(task.state);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['assistant-state'] });
    void qc.invalidateQueries({ queryKey: ['assistant-task', task.id] });
    void qc.invalidateQueries({ queryKey: ['boards'] });
    void qc.invalidateQueries({ queryKey: ['board'] });
  };
  const cancel = useMutation({ mutationFn: () => api.assistantCancelTask(task.id, L("用户在便签上取消", "Cancelled from sticky note")), onSuccess: refresh, onSettled: () => setConfirmCancel(false) });
  const release = useMutation({ mutationFn: () => api.assistantReleaseTask(task.id), onSuccess: refresh, onSettled: () => setConfirmRelease(false) });
  const start = useMutation({ mutationFn: () => api.assistantStartPlanned(task.id), onSuccess: refresh });
  const saveStage = useMutation({
    mutationFn: (stageTitle: string | null) => api.assistantUpdateTask(task.id, { stageTitle }),
    onSuccess: () => { setEditingStage(false); refresh(); }
  });
  const detail = useQuery({ queryKey: ['assistant-task', task.id, task.updatedAt], queryFn: () => api.assistantTask(task.id), enabled: expanded, staleTime: 10_000 });
  const reviews = detail.data?.reviews ?? [];
  const latestReview = reviews.at(-1);
  const supersededBy = task.supersededBy;
  const externalRef = task.externalRef;
  const successorFromState = supersededBy?.kind === 'task' && supersededBy.id
    ? [...companion.allTasks, ...companion.archivedTasks].find(candidate => candidate.id === supersededBy.id)
    : undefined;
  const successorInfo = detail.data?.supersededByTask ?? (successorFromState ? {
    id: successorFromState.id,
    title: successorFromState.title,
    stageTitle: successorFromState.stageTitle,
    state: successorFromState.state,
    sessionId: successorFromState.sessionId
  } : undefined);

  useEffect(() => {
    if (!expanded) setEditingStage(false);
  }, [expanded]);

  useEffect(() => {
    setStageDraft(task.stageTitle ?? '');
  }, [task.stageTitle, task.id]);

  // 「取消」要点两次：第一次变红提示，3 秒内再点才真的撕掉。
  useEffect(() => {
    if (!confirmCancel) return;
    const timer = window.setTimeout(() => setConfirmCancel(false), 3_000);
    return () => window.clearTimeout(timer);
  }, [confirmCancel]);

  useEffect(() => {
    if (!confirmRelease) return;
    const timer = window.setTimeout(() => setConfirmRelease(false), 3_000);
    return () => window.clearTimeout(timer);
  }, [confirmRelease]);

  // 眼看着它被验收：盖章 + 彩纸。打开抽屉之前就已经关掉的便签直接显示章，不重播。
  useEffect(() => {
    if (previousState.current !== 'closed' && task.state === 'closed') {
      setFreshStamp(true);
      if (task.outcome === 'accepted' && article.current) burst(article.current.getBoundingClientRect(), 'confetti', 14);
    }
    previousState.current = task.state;
  }, [task.state, task.outcome]);

  // 被定位：滚到视野中间，闪两圈、轻轻晃一下。
  useEffect(() => {
    if (!highlightNonce || !article.current) return;
    const reduced = prefersReducedMotion();
    const target = article.current;
    const timer = window.setTimeout(() => {
      target.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' });
      if (reduced) return;
      ring.current?.animate([
        { opacity: 0, transform: 'scale(.97)' }, { opacity: 1, transform: 'scale(1.01)', offset: 0.25 },
        { opacity: 0, transform: 'scale(1.05)', offset: 0.5 }, { opacity: 1, transform: 'scale(1.01)', offset: 0.75 }, { opacity: 0, transform: 'scale(1.05)' }
      ], { duration: 1500, delay: 280, easing: 'ease-out' });
      target.animate([{ rotate: '0deg' }, { rotate: '-2.4deg', offset: 0.2 }, { rotate: '2deg', offset: 0.4 }, { rotate: '-1.1deg', offset: 0.6 }, { rotate: '.5deg', offset: 0.8 }, { rotate: '0deg' }], { duration: 760, delay: 320, easing: 'ease-in-out' });
    }, 60);
    return () => window.clearTimeout(timer);
  }, [highlightNonce]);

  const ask = () => {
    const store = useCompanionStore.getState();
    const draft = L(`关于便签「${displayTitle}」（${task.id}）：`, `Regarding note "${displayTitle}" (${task.id}): `);
    store.closeDrawer();
    if (isNonMainOwner && task.ownerSessionId) {
      useDockStore.getState().setSessionDraft(task.ownerSessionId, draft);
      nav.openSession(task.ownerSessionId);
      return;
    }
    store.draftForMain(draft);
    nav.openMain();
  };
  const openSession = (where: 'primary' | 'pane') => {
    useCompanionStore.getState().closeDrawer();
    nav.openTask(task, where);
  };

  const handleNoteContextMenu = useContextMenuTrigger(useCallback((point, event) => {
    const targetEl = event.target instanceof Element ? event.target : null;
    // 阶段标题内联输入框留给场景 7（输入框右键菜单）
    if (targetEl?.closest('input, textarea, a[href]')) return null;

    const entries = buildStickyNoteContextMenuEntries({
      task,
      closed,
      displayTitle,
      isNonMainOwner,
      effectiveOwnerName,
      kittenName,
      locale,
      startPending: start.isPending,
      releasePending: release.isPending,
      cancelPending: cancel.isPending,
      onAsk: () => ask(),
      onOpenPane: () => openSession('pane'),
      onOpenPrimary: () => openSession('primary'),
      onStart: () => start.mutate(),
      onRelease: () => release.mutate(),
      onCancel: () => cancel.mutate()
    });

    return {
      id: `sticky-note-${task.id}`,
      ariaLabel: bi(`便签「${displayTitle}」操作`, `Sticky note actions for ${displayTitle}`, locale),
      testId: 'sticky-note-context-menu',
      point,
      entries
    };
  }, [task, closed, displayTitle, effectiveOwnerName, isNonMainOwner, kittenName, locale, start, release, cancel]));

  const live = task.state === 'running';
  // 便签上一直显示耗时：排队看等了多久，进行中每秒递增，待验收/已完成定格在执行结束。
  // 父级 now 每 30 秒推一次，实时部分由这里的定时器补齐。
  const initialElapsed = resolveElapsed(task, now);
  const clockNow = useElapsedNow(initialElapsed.live, initialElapsed.phase === 'running' ? 1_000 : 30_000);
  const elapsed = resolveElapsed(task, clockNow);
  const elapsedValue = elapsedText(elapsed, locale);
  const waitingMs = resolveTaskWaitingMs(task, now);
  const waitingBadge = waitingMs !== undefined ? formatWaitingAge(waitingMs, locale) : '';
  const since = sinceLabel(closed ? task.closedAt ?? task.updatedAt : task.updatedAt, now);
  const style = { '--tilt': `${noteTilt(task.id)}deg`, '--tape-tilt': `${tapeTilt(task.id)}deg` } as CSSProperties;
  const actionLabelPrefix = L(`便签「${displayTitle}」`, `Note "${displayTitle}"`);
  const isPlannedOpen = Boolean(task.plan && !closed);
  const askButtonText = isNonMainOwner
    ? L("问调度", "Ask Host")
    : L(`问问${kittenName}`, `Ask ${kittenName}`);

  const actions = <div className="ui-note-actions">
    <HoverTooltip content={L(`把这张便签带去问${effectiveOwnerName}`, `Ask ${effectiveOwnerName} about this note`)} side="top">
      <button type="button" className="ui-note-action" data-note-action="ask" data-primary={expanded && !isPlannedOpen ? '' : undefined} onClick={ask} aria-label={L(`${actionLabelPrefix}：问问${effectiveOwnerName}`, `${actionLabelPrefix}: Ask ${effectiveOwnerName}`)}><MessageCircleHeart size={12}/><span className="ui-note-action-text">{askButtonText}</span></button>
    </HoverTooltip>
    {task.sessionId && (
      <HoverTooltip content={L("在右侧副屏打开该会话（不离开当前视图）", "Open this session in the right side pane (stay in current view)")} side="top">
        <button type="button" className="ui-note-action" data-note-action="side-open" data-secondary={expanded ? '' : undefined} onClick={() => openSession('pane')} aria-label={L(`${actionLabelPrefix}：侧边打开（右侧副屏）`, `${actionLabelPrefix}: Open in side pane`)}><PanelRightOpen size={12}/><span className="ui-note-action-text">{L("侧边打开", "Side Pane")}</span></button>
      </HoverTooltip>
    )}
    {task.sessionId && (
      <HoverTooltip content={L("直接跳转到该会话（切换主视图）", "Jump directly to this session (switches main view)")} side="top">
        <button type="button" className="ui-note-action" data-note-action="jump-open" onClick={() => openSession('primary')} aria-label={L(`${actionLabelPrefix}：跳转打开（切换主视图）`, `${actionLabelPrefix}: Jump to session (switch main view)`)}><ExternalLink size={12}/><span className="ui-note-action-text">{L("跳转打开", "Open Full")}</span></button>
      </HoverTooltip>
    )}
    {isPlannedOpen && (
      <HoverTooltip content={L("按计划开工", "Start plan")} side="top">
        <button type="button" className="ui-note-action" data-note-action="start-plan" data-primary="" disabled={start.isPending} onClick={() => start.mutate()} aria-label={L(`${actionLabelPrefix}：开工`, `${actionLabelPrefix}: Start`)}>{start.isPending ? <LoaderCircle size={12} className="animate-spin"/> : <Play size={12}/>}<span className="ui-note-action-text">{L("开工", "Start")}</span></button>
      </HoverTooltip>
    )}
    {task.adopted && task.sessionId && (
      <HoverTooltip content={confirmRelease ? L("再点一次确认解除接管（保留对话历史）", "Click again to release (keeps history)") : L("解除小猫接管，回归普通会话", "Release from companion back to normal session")} side="top">
        <button type="button" className="ui-note-action" data-note-action="release" data-danger={confirmRelease ? '' : undefined} data-confirm={confirmRelease || undefined} disabled={release.isPending} onClick={() => { if (confirmRelease) release.mutate(); else setConfirmRelease(true); }} aria-label={confirmRelease ? L(`${actionLabelPrefix}：再点一次确认解除接管`, `${actionLabelPrefix}: Click again to release`) : L(`${actionLabelPrefix}：解除接管`, `${actionLabelPrefix}: Release`)}>{release.isPending ? <LoaderCircle size={12} className="animate-spin"/> : <Unlink size={12}/>}<span className="ui-note-action-text">{confirmRelease ? L("确认解绑？", "Confirm?") : L("解绑", "Release")}</span></button>
      </HoverTooltip>
    )}
    {!closed && (
      <HoverTooltip content={confirmCancel ? L("再点一次确认撕掉", "Click again to cancel note") : L("取消这张便签", "Cancel this note")} side="top">
        <button type="button" className="ui-note-action" data-note-action="cancel" data-danger="" data-confirm={confirmCancel || undefined} disabled={cancel.isPending} onClick={() => { if (confirmCancel) cancel.mutate(); else setConfirmCancel(true); }} aria-label={confirmCancel ? L(`${actionLabelPrefix}：再点一次确认取消`, `${actionLabelPrefix}: Click again to cancel`) : L(`${actionLabelPrefix}：取消`, `${actionLabelPrefix}: Cancel`)}>{cancel.isPending ? <LoaderCircle size={12} className="animate-spin"/> : <Trash2 size={12}/>}<span className="ui-note-action-text">{confirmCancel ? L("确认撕掉？", "Confirm?") : L("取消", "Cancel")}</span></button>
      </HoverTooltip>
    )}
  </div>;

  return <div className="ui-note-slot" data-flip-id={task.id} data-expanded={expanded || undefined} style={{ '--i': index } as CSSProperties}>
    <article ref={article} onContextMenu={handleNoteContextMenu} className={`ui-note ui-note-paper-${tone}`} data-live={live || undefined} style={style} aria-label={`${noteToneLabel[tone]}${L("：", ": ")}${displayTitle}`}>
      <span className="ui-note-tape" aria-hidden="true"/>
      <span ref={ring} className="ui-note-ring" aria-hidden="true"/>
      {closed && <span className="ui-note-stamp" data-fresh={freshStamp || undefined} aria-hidden="true">{task.outcome === 'cancelled' ? L("已取消", "Cancelled") : <><Check size={11} strokeWidth={3}/>{L("已验收", "Approved")}</>}</span>}
      <button type="button" className="ui-note-main" aria-expanded={expanded} onClick={() => onToggle(task.id)}>
        <span className="ui-note-status ui-note-ink">
          <span className="ui-note-dot"/>
          <span className="truncate">{noteToneLabel[tone]}{task.round > 0 ? L(` · 返工 ${task.round} 次`, ` · Rework ×${task.round}`) : ''}</span>
          {/* 盖了章的便签右上角留给印章，时间挪到底下那行。 */}
          {elapsedValue && !closed && <span className="ml-auto shrink-0 font-normal tabular-nums text-zinc-500" title={since ? L(`最后活动 ${since}`, `Last active ${since}`) : undefined}>{elapsedValue}</span>}
        </span>
        <span className="ui-note-title" title={hasDistinctStage ? L(`原标题：${task.title}`, `Original title: ${task.title}`) : undefined}>{displayTitle}</span>
        {live && <span className="ui-note-progress" aria-hidden="true"/>}
        <span className="ui-note-meta">
          {waitingBadge && (
            <span
              data-waiting-age=""
              data-stale={task.stale ? 'true' : undefined}
              title={task.waitingSince ? L(`自 ${sinceLabel(task.waitingSince, now) || task.waitingSince} 起等待`, `Waiting since ${sinceLabel(task.waitingSince, now) || task.waitingSince}`) : undefined}
              className={`inline-flex items-center gap-0.5 rounded-full border px-1.5 py-px text-[10px] font-medium tabular-nums ${
                task.stale
                  ? 'border-orange-300 bg-orange-50 text-orange-700'
                  : 'border-amber-200/80 bg-amber-50/80 text-amber-700'
              }`}
            >
              <Hourglass size={9}/>
              {waitingBadge}
            </span>
          )}
          {showOwnerBadge && isNonMainOwner && ownerLabel && (
            <span className="inline-flex max-w-[130px] items-center gap-0.5 truncate rounded-full border border-sky-200 bg-sky-50 px-1.5 py-px text-[10px] font-medium text-sky-700 dark:text-sky-300" title={L(`由 ${ownerLabel} 编排派发`, `Orchestrated by ${ownerLabel}`)}>
              <Zap size={9} className="shrink-0"/>
              <span className="truncate">{ownerLabel}</span>
            </span>
          )}
          {task.adopted && <span className="inline-flex items-center gap-0.5 rounded-full border border-amber-200 bg-amber-50 px-1.5 py-px text-[10px] font-medium text-amber-700"><PawPrint size={9}/>{L("已接管", "Adopted")}</span>}
          {task.nodeId && (
            <span
              data-testid={`sticky-note-node-${task.id}`}
              title={L(`运行节点：${task.nodeName ?? task.nodeId}`, `Node: ${task.nodeName ?? task.nodeId}`)}
              className="inline-flex max-w-[120px] items-center gap-0.5 truncate rounded-full border border-zinc-200/85 bg-zinc-50/90 px-1.5 py-px text-[10px] font-medium text-zinc-600"
            >
              <Server size={9} className="shrink-0 text-zinc-400"/>
              <span className="truncate">{task.nodeName ?? task.nodeId}</span>
            </span>
          )}
          {task.doneWhen.length > 0 && <span className="inline-flex items-center gap-1"><ListChecks size={11}/>{task.doneWhen.length}  {L("条标准", " criteria")}</span>}
          {task.expectMinutes ? <span className="inline-flex items-center gap-1"><Clock size={11}/>{L("约", "~")} {task.expectMinutes}  {L("分钟", "m")}</span> : null}
          {(agent || task.agentId) && <span className="inline-flex min-w-0 items-center gap-1"><AgentIcon agentId={task.agentId} agentName={agent?.name} size={11}/><span className="truncate">{agent?.name ?? task.agentId}</span></span>}
          {closed && elapsedValue && <span className="shrink-0 tabular-nums" title={since ? L(`完成于 ${since}`, `Completed ${since}`) : undefined}>{elapsedValue}</span>}
        </span>
      </button>
      <div className="ui-note-details" aria-hidden={!expanded} inert={!expanded}>
        <div>
          <div className="space-y-3 px-3 pb-2">
            {(hasDistinctStage || editingStage) && (
              <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-zinc-500">
                {hasDistinctStage && <span>{L("原标题：", "Original: ")}<span className="text-zinc-700">{task.title}</span></span>}
              </div>
            )}
            {editingStage ? (
              <form
                onSubmit={event => {
                  event.preventDefault();
                  saveStage.mutate(stageDraft.trim() || null);
                }}
                className="flex items-center gap-1.5"
              >
                <input
                  type="text"
                  value={stageDraft}
                  maxLength={120}
                  onChange={event => setStageDraft(event.target.value)}
                  placeholder={L("输入当前阶段标题（留空恢复原标题）", "Current stage title (empty to reset)")}
                  aria-label={L("当前阶段标题", "Current stage title")}
                  className="ui-field h-7 min-w-0 flex-1 rounded-md border border-zinc-300 bg-white px-2 text-[12px] text-zinc-900"
                />
                <HoverTooltip content={L("保存阶段标题", "Save stage title")} side="top">
                  <button type="submit" disabled={saveStage.isPending} aria-label={L("保存阶段标题", "Save stage title")} className="inline-flex h-7 items-center gap-1 rounded-md bg-zinc-900 px-2 text-[11.5px] font-medium text-white hover:bg-zinc-700 disabled:opacity-45">
                    {saveStage.isPending ? <LoaderCircle size={11} className="animate-spin"/> : <Check size={11}/>}
                    {L("保存", "Save")}
                  </button>
                </HoverTooltip>
                <HoverTooltip content={L("取消编辑", "Cancel edit")} side="top">
                  <button type="button" onClick={() => { setEditingStage(false); setStageDraft(task.stageTitle ?? ''); }} className="grid h-7 w-7 place-items-center rounded-md text-zinc-500 hover:bg-zinc-900/5 hover:text-zinc-800" aria-label={L("取消编辑", "Cancel edit")}>
                    <X size={12}/>
                  </button>
                </HoverTooltip>
              </form>
            ) : (
              <div className="flex items-center">
                <HoverTooltip content={task.stageTitle ? L("修改当前阶段标题", "Edit current stage title") : L("设置当前阶段标题", "Set current stage title")} side="top">
                  <button
                    type="button"
                    onClick={() => { setStageDraft(task.stageTitle ?? ''); setEditingStage(true); }}
                    className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-zinc-500 transition-colors hover:bg-zinc-900/5 hover:text-zinc-800"
                  >
                    <PencilLine size={10.5}/>
                    {task.stageTitle ? L("修改阶段标题", "Edit stage title") : L("设置阶段标题", "Set stage title")}
                  </button>
                </HoverTooltip>
              </div>
            )}
            {(supersededBy || externalRef) && (
              <div data-superseded-by="" className="flex flex-wrap items-center gap-1.5 rounded-lg border border-zinc-200/80 bg-zinc-900/[.03] px-2.5 py-1.5 text-[11.5px] text-zinc-600">
                <ArrowRight size={11.5} className="shrink-0 text-zinc-400"/>
                <span className="font-medium text-zinc-700">{L("已被取代：", "Superseded by ")}</span>
                {supersededBy?.kind === 'task' && supersededBy.id && (
                  <button
                    type="button"
                    onClick={() => useCompanionStore.getState().openDrawer({ highlight: supersededBy.id! })}
                    className="inline-flex min-w-0 items-center gap-1 rounded bg-white px-1.5 py-0.5 font-medium text-blue-700 underline decoration-blue-300 underline-offset-2 hover:bg-blue-50"
                  >
                    <span className="truncate">{successorInfo ? taskDisplayTitle(successorInfo) : supersededBy.id}</span>
                    <span className="shrink-0 font-mono text-[10.5px] text-zinc-400">({supersededBy.id})</span>
                  </button>
                )}
                {supersededBy?.url && isSafeHttpUrl(supersededBy.url) && (
                  <a
                    href={supersededBy.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-w-0 items-center gap-1 truncate font-medium text-blue-700 underline decoration-blue-300 underline-offset-2 hover:text-blue-800"
                  >
                    <span className="truncate">{supersededBy.id && supersededBy.kind === 'external' ? supersededBy.id : supersededBy.url}</span>
                    <ExternalLink size={10.5} className="shrink-0"/>
                  </a>
                )}
                {supersededBy?.kind === 'external' && !supersededBy.url && supersededBy.id && (
                  <span className="rounded bg-white px-1.5 py-0.5 font-mono text-[11px] text-zinc-700">{supersededBy.id}</span>
                )}
                {externalRef && externalRef !== supersededBy?.url && externalRef !== supersededBy?.id && (
                  isSafeHttpUrl(externalRef) ? (
                    <a
                      href={externalRef}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex min-w-0 items-center gap-1 truncate font-medium text-blue-700 underline decoration-blue-300 underline-offset-2 hover:text-blue-800"
                    >
                      <span className="truncate">{externalRef}</span>
                      <ExternalLink size={10.5} className="shrink-0"/>
                    </a>
                  ) : (
                    <span className="rounded bg-white px-1.5 py-0.5 font-mono text-[11px] text-zinc-700">{externalRef}</span>
                  )
                )}
                {supersededBy?.note && <span className="text-zinc-500">· {supersededBy.note}</span>}
              </div>
            )}
            {((detail.data?.task?.notes ?? task.notes).trim()) && <p className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-[12.5px] leading-5 text-zinc-700">{(detail.data?.task?.notes ?? task.notes).trim()}</p>}
            {task.doneWhen.length > 0 && <div>
              <div className="mb-1.5 text-[11px] font-semibold tracking-[.04em] text-zinc-500">{L("完成标准", "Acceptance Criteria")}{latestReview ? ` · ${verdictLabel[latestReview.verdict]}` : ''}</div>
              <ul className="space-y-1">
                {checksFor(task, latestReview).map((item, checkIndex) => <li key={checkIndex} className="ui-note-check" data-met={item.met === undefined ? undefined : String(item.met)} title={item.evidence}>
                  <span className="ui-note-check-box">{item.met === true ? <Check size={10} strokeWidth={3}/> : item.met === false ? <span className="text-[10px] font-bold leading-none">×</span> : null}</span>
                  <span className="min-w-0 break-words">{item.criterion}{item.evidence && <span className="mt-0.5 block text-[11.5px] text-zinc-500">{item.evidence}</span>}</span>
                </li>)}
              </ul>
            </div>}
            {latestReview?.note && <div className="rounded-lg bg-zinc-900/[.04] px-2.5 py-2 text-[12px] leading-5 text-zinc-600"><span className="font-medium text-zinc-800">{effectiveOwnerName}{L("的验收意见：", "'s review:")}</span>{latestReview.note}</div>}
            {expanded && detail.isLoading && <div className="flex items-center gap-1.5 text-[11.5px] text-zinc-400"><LoaderCircle size={11} className="animate-spin"/>{L("正在取验收记录…", "Loading review log…")}</div>}
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-zinc-500">
              {task.cwd && <span title={task.cwd} className="truncate">📁 {workspaceLabel(task.cwd)}</span>}
              {(task.model || task.reasoningEffort) && <span title={L("派活时选定的模型与思考深度", "Model & reasoning selected at dispatch")}>⚙ {[task.model, task.reasoningEffort].filter(Boolean).join(' · ')}</span>}
              <span>{task.adopted ? L("接管于", "Adopted ") : L("派出于", "Dispatched ")} {sinceLabel(task.adoptedAt ?? task.createdAt, now) || L("刚刚", "just now")}</span>
              {reviews.length > 1 && <span className="inline-flex items-center gap-1"><RotateCcw size={10}/>{L("验收过", "Reviewed ")} {reviews.length}  {L("次", "x")}</span>}
              <span className="font-mono text-zinc-400">{task.id}</span>
            </div>
          </div>
        </div>
      </div>
      {actions}
      {expanded && (
        <HoverTooltip content={L("收起便签", "Collapse note")} side="top" align="end">
          <button type="button" onClick={() => onToggle(task.id)} className="absolute bottom-2 right-3 grid h-6 w-6 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-900/5 hover:text-zinc-800" aria-label={L("收起便签", "Collapse note")}><ChevronUp size={14}/></button>
        </HoverTooltip>
      )}
    </article>
  </div>;
});
