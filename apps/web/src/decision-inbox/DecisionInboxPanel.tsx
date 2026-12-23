import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, Check, ChevronRight, ChevronUp, CornerUpLeft, RefreshCw, X } from 'lucide-react';
import { isStewardProposalCard, type DecisionInboxCard } from '@agent-dock/agent-dock-shared';
import { useBi, useLocale } from '../i18n';
import { HoverTooltip } from '../HoverTooltip';
import { Spinner } from '../Loaders';
import { isMac } from '../useShortcuts';
import { useIsTouchOrMobile } from '../mobile-ui';
import { createCompositionGuard, type CompositionGuard } from '../composer-keyboard';
import {
  classifyAskOtherKeyDown,
  focusAskQuestionControl,
  formatAskIncompleteHint,
  resolveAskOtherPlaceholder
} from '../ask-user-question-input';
import { StewardProposalItemsList } from '../copilot-hub/StewardProposalCard';
import {
  formatDecisionBatchProgressLabel,
  type DecisionBatchProgress,
  type DecisionInboxController
} from './useDecisionInbox';
import {
  askSpec,
  canAnswerInline,
  cardKey,
  confirmSpec,
  declarativeSpec,
  emptyDraft,
  isDraftComplete,
  keyQuestionId,
  pickOption,
  selectedProposalRisk,
  selectedProposalWorkstreamIds,
  stewardProposalOf,
  type InboxDraft
} from './inbox-model';

export type InboxPanelMode = 'docked' | 'overlay' | 'sheet';

/** 输入框上方的唯一计数入口：有已填草稿时直接给「发送 N 项」，不必打开抽屉。 */
export function DecisionInboxCapsule({
  activeCount,
  readyCount,
  sending,
  batchProgress,
  onOpen,
  onSend
}: {
  activeCount: number;
  readyCount: number;
  sending: boolean;
  batchProgress?: DecisionBatchProgress | null;
  onOpen(): void;
  onSend(): void;
}) {
  const L = useBi();
  const shortcut = isMac() ? '⌘⇧D' : 'Ctrl+Shift+D';
  if (!activeCount && !readyCount && !sending) return null;
  const showSend = readyCount > 0 || sending;
  const sendLabel = sending
    ? formatDecisionBatchProgressLabel(batchProgress, L)
    : L(`发送 ${readyCount} 项`, `Send ${readyCount}`);
  return (
    <div className="pointer-events-none flex justify-center pb-2">
      <div data-testid="decision-inbox-capsule" className="ui-inbox-capsule pointer-events-auto inline-flex h-[34px] items-center gap-0.5 rounded-full px-1">
        <HoverTooltip content={L(`打开待拍板（${shortcut}）`, `Open decisions (${shortcut})`)}>
        <button
          type="button"
          data-testid="decision-inbox-capsule-open"
          onClick={onOpen}
          className="inline-flex h-7 items-center gap-2 rounded-full pl-2.5 pr-2 text-[13px] text-zinc-800 transition-colors hover:bg-zinc-100"
        >
          <span aria-hidden="true" className="ui-attn-dot h-1.5 w-1.5 rounded-full"/>
          <span><b className="font-semibold tabular-nums">{activeCount}</b> {L('项待拍板', activeCount === 1 ? 'decision' : 'decisions')}</span>
          {!sending && (readyCount > 0
            ? <span className="tabular-nums text-zinc-500">· {L(`已填 ${readyCount}`, `${readyCount} ready`)}</span>
            : <ChevronUp size={14} className="text-zinc-400"/>)}
        </button>
        </HoverTooltip>
        {showSend && (
          <HoverTooltip content={L('一次发送，只触发 1 轮', 'Send together in one turn')}>
          <button
            type="button"
            data-testid="decision-inbox-capsule-send"
            disabled={sending}
            aria-busy={sending || undefined}
            onClick={onSend}
            className="ui-pop-in inline-flex h-[26px] items-center gap-1.5 rounded-full bg-accent px-3 text-[12.5px] font-medium tabular-nums text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-65"
          >
            {sending && <Spinner size={12} className="text-current opacity-85" label={L('正在发送', 'Sending')}/>}
            <span>{sendLabel}</span>
          </button>
          </HoverTooltip>
        )}
      </div>
    </div>
  );
}

/**
 * 决策收件箱面板：宽屏停靠在会话右侧（无模糊、不打断阅读），中屏浅遮罩浮层，窄屏底部 Sheet。
 * 卡片之间只有一条发丝线；草稿态用一枚墨色对勾表达；键盘 ↑↓ 切换、1–9 作答、⌘↵ 聚合发送、Esc 关闭。
 */
export function DecisionInboxPanel({
  mode,
  inbox,
  focusKey,
  onFocusKeyChange,
  onClose,
  onLocate,
  onSkip,
  onSkipAll,
  onSendOne,
  onSendBatch
}: {
  mode: InboxPanelMode;
  inbox: DecisionInboxController;
  focusKey?: string;
  onFocusKeyChange(key?: string): void;
  onClose(): void;
  onLocate(card: DecisionInboxCard): void;
  /** 跳过 = 0 token；由父级给出 4 秒「撤销」。 */
  onSkip(card: DecisionInboxCard): void;
  onSkipAll(cards: DecisionInboxCard[]): void;
  onSendOne(card: DecisionInboxCard): void;
  onSendBatch(note?: string, options?: { onAllSucceeded?: () => void }): void;
}) {
  const L = useBi();
  const panelRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [staleOpen, setStaleOpen] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState('');
  const { active, stale, drafts, ready } = inbox;
  const batchProgress = inbox.batchProgress ?? null;
  const failedCardErrors = inbox.failedCardErrors ?? {};
  const visible = useMemo(() => [...active, ...(staleOpen ? stale : [])], [active, stale, staleOpen]);
  // 底栏进度只统计眼前看得到的卡：沉底的过时卡展开后才计入。
  const visibleReady = visible.filter(card => isDraftComplete(card, drafts[cardKey(card)])).length;
  const sending = inbox.batch.isPending || Boolean(batchProgress);
  const mod = isMac() ? '⌘' : 'Ctrl';
  const submitStateOf = (key: string): 'submitting' | 'collapsing' | undefined => {
    if (batchProgress?.collapsingKeys.has(key)) return 'collapsing';
    if (batchProgress?.submittingKeys.has(key)) return 'submitting';
    return undefined;
  };

  useEffect(() => {
    if (focusKey && !visible.some(card => cardKey(card) === focusKey)) {
      if (stale.some(card => cardKey(card) === focusKey)) setStaleOpen(true);
      else onFocusKeyChange(active[0] ? cardKey(active[0]) : undefined);
    } else if (!focusKey && active[0]) {
      onFocusKeyChange(cardKey(active[0]));
    }
  }, [active, focusKey, onFocusKeyChange, stale, visible]);

  useEffect(() => {
    const frame = requestAnimationFrame(() => panelRef.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, []);

  useEffect(() => {
    // 只滚面板自己的列表：scrollIntoView 会连带滚动外层 overflow-hidden 的应用壳（滑入动画期间尤其明显，整个界面会被横向挤偏）。
    const list = listRef.current;
    const card = focusKey ? list?.querySelector<HTMLElement>(`[data-inbox-card="${CSS.escape(focusKey)}"]`) : null;
    if (!list || !card) return;
    const listRect = list.getBoundingClientRect();
    const rect = card.getBoundingClientRect();
    const delta = rect.top < listRect.top ? rect.top - listRect.top - 8 : rect.bottom > listRect.bottom ? Math.min(rect.bottom - listRect.bottom + 8, rect.top - listRect.top - 8) : 0;
    if (delta) list.scrollBy({ top: delta, behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }, [focusKey]);

  useEffect(() => {
    if (!staleOpen) return;
    const frame = requestAnimationFrame(() => {
      const list = listRef.current;
      const box = list?.querySelector<HTMLElement>('.ui-inbox-stale');
      if (!list || !box) return;
      const listRect = list.getBoundingClientRect();
      const boxRect = box.getBoundingClientRect();
      const delta = boxRect.bottom > listRect.bottom ? Math.min(boxRect.bottom - listRect.bottom + 12, boxRect.top - listRect.top - 16) : 0;
      if (delta > 0) list.scrollBy({ top: delta, behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    });
    return () => cancelAnimationFrame(frame);
  }, [staleOpen]);

  const sendBatch = () => {
    if (!ready.length || sending) return;
    onSendBatch(noteOpen ? note : undefined, {
      onAllSucceeded: () => {
        setNote('');
        setNoteOpen(false);
      }
    });
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const typing = event.target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName);
    if (event.key === 'Escape') {
      event.preventDefault();
      if (typing) (event.target as HTMLElement).blur();
      else onClose();
      return;
    }
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      sendBatch();
      return;
    }
    if (typing) return;
    const keys = visible.map(cardKey);
    if (['ArrowDown', 'ArrowUp', 'j', 'k'].includes(event.key) && keys.length) {
      event.preventDefault();
      const index = focusKey ? keys.indexOf(focusKey) : -1;
      const next = event.key === 'ArrowDown' || event.key === 'j' ? Math.min(keys.length - 1, index + 1) : Math.max(0, index - 1);
      onFocusKeyChange(keys[next]);
      return;
    }
    if (/^[1-9]$/.test(event.key) && focusKey) {
      if (submitStateOf(focusKey)) return;
      const card = visible.find(item => cardKey(item) === focusKey);
      if (!card || !canAnswerInline(card)) return;
      const draft = drafts[focusKey];
      const index = Number(event.key) - 1;
      event.preventDefault();
      if (card.kind === 'confirm') {
        if (index < 2) inbox.setDraft(card, { ...(draft ?? emptyDraft()), decision: index === 0 ? 'confirm' : 'cancel' });
      } else if (card.kind === 'declarative') {
        const action = declarativeSpec(card)?.actions[index];
        if (action) inbox.setDraft(card, { ...(draft ?? emptyDraft()), action: action.value });
      } else {
        const qid = keyQuestionId(card, draft);
        const option = askSpec(card)?.questions.find(q => q.id === qid)?.options[index];
        if (qid && option) inbox.setDraft(card, pickOption(card, draft, qid, option.value));
      }
    }
  };

  const body = (
    <section
      ref={panelRef}
      tabIndex={-1}
      role="dialog"
      aria-modal={mode !== 'docked'}
      aria-label={L('待拍板', 'Decisions')}
      data-testid="decision-inbox-panel"
      data-mode={mode}
      onKeyDown={onKeyDown}
      className={
        mode === 'docked'
          ? 'ui-inbox-dock flex h-full w-[388px] xl:w-[400px] min-w-0 shrink-0 flex-col border-l border-zinc-200 bg-canvas outline-none'
          : mode === 'overlay'
            ? 'ui-inbox-overlay absolute inset-y-0 right-0 z-40 flex w-[400px] max-w-[92%] flex-col border-l border-zinc-200 bg-canvas outline-none'
            : 'ui-inbox-sheet fixed inset-x-0 bottom-0 z-[70] flex h-[84dvh] flex-col rounded-t-[18px] bg-canvas outline-none'
      }
    >
      {mode === 'sheet' && <div aria-hidden="true" className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-zinc-300"/>}
      <header className="flex shrink-0 items-start gap-2 pb-2.5 pl-5 pr-3 pt-4">
        <h2 className="flex items-baseline gap-2 text-[15px] font-semibold tracking-tight text-zinc-900">
          {L('待拍板', 'Decisions')}
          {active.length > 0 && <span className="text-[14px] font-medium tabular-nums text-zinc-400">{active.length}</span>}
        </h2>
        <span className="flex-1"/>
        <HoverTooltip content={L('关闭  Esc', 'Close  Esc')}>
          <button type="button" data-testid="decision-inbox-close" onClick={onClose} aria-label={L('关闭（Esc）', 'Close (Esc)')} className="grid h-8 w-8 place-items-center rounded-lg text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-800">
            <X size={17}/>
          </button>
        </HoverTooltip>
      </header>
      <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {active.length === 0 && (
          <div data-testid="decision-inbox-empty" className="px-6 pb-8 pt-14 text-center">
            <div className="ui-pop-in mx-auto mb-3 grid h-10 w-10 place-items-center rounded-full border border-zinc-200 bg-zinc-50 text-zinc-500">
              <Check size={17}/>
            </div>
            <div className="text-[14.5px] font-medium text-zinc-800">{L('当前没有待拍板项', 'No pending decisions')}</div>
            <p className="mx-auto mt-1 max-w-[280px] text-[12.5px] leading-[1.6] text-zinc-400">
              {L('全部询问卡与确认卡都已清空。有新卡片出现时会自动聚合到这里，输入框上方也会轻轻提示。', 'All question and confirmation cards are clear. New cards will gather here automatically with a quiet prompt above the composer.')}
            </p>
            <div className="mt-4 flex justify-center">
              <button
                type="button"
                data-testid="decision-inbox-refresh"
                disabled={inbox.query.isFetching}
                onClick={() => inbox.refresh()}
                className="inline-flex h-8 items-center gap-1.5 rounded-[9px] border border-zinc-200 px-3 text-[12.5px] font-medium text-zinc-700 transition-colors hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-50"
              >
                <RefreshCw size={12} className={inbox.query.isFetching ? 'animate-spin' : ''}/>
                {L('刷新检查', 'Refresh')}
              </button>
            </div>
            {mode !== 'sheet' && (
              <div className="mt-6 flex flex-wrap justify-center gap-x-3.5 gap-y-1 text-[11.5px] text-zinc-400">
                <span>{mod}⇧D {L('开关', 'toggle')}</span>
                <span>1–9 {L('快捷作答', 'quick pick')}</span>
                <span>{mod}↵ {L('聚合作答', 'send batch')}</span>
                <span>Esc {L('关闭', 'close')}</span>
              </div>
            )}
            {(inbox.snapshot?.invalidated.length ?? 0) > 0 && (
              <div data-testid="decision-inbox-recent-invalidated" className="mt-6 border-t border-zinc-200 pt-4 text-left">
                <div className="mb-1.5 text-[11.5px] font-medium text-zinc-400">
                  {L('最近已自动收起', 'Recently auto-cleared')} ({inbox.snapshot!.invalidated.length})
                </div>
                <ul className="space-y-1">
                  {inbox.snapshot!.invalidated.slice(0, 4).map(item => (
                    <li key={`${item.pluginId}:${item.instanceId}`} className="flex items-center justify-between gap-2 text-[12px] text-zinc-500">
                      <span className="min-w-0 truncate">{item.title || item.instanceId}</span>
                      <span className="shrink-0 text-[11.5px] text-zinc-400">{item.reason}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
        {active.map((card, index) => {
          const key = cardKey(card);
          return (
            <InboxItem
              key={key}
              card={card}
              first={index === 0}
              focused={focusKey === key}
              showFocusBar={mode !== 'sheet'}
              draft={drafts[key]}
              submitState={submitStateOf(key)}
              errorMessage={failedCardErrors[key]}
              onFocus={() => onFocusKeyChange(key)}
              onDraft={next => inbox.setDraft(card, next)}
              onLocate={() => onLocate(card)}
              onSkip={() => onSkip(card)}
              onSendOne={() => onSendOne(card)}
              sending={sending}
            />
          );
        })}
        {stale.length > 0 && (
          <>
            <button
              type="button"
              data-testid="decision-inbox-stale-toggle"
              aria-expanded={staleOpen}
              onClick={() => setStaleOpen(value => !value)}
              className="flex w-full items-center gap-2 border-t border-zinc-200 px-5 py-3 text-left text-[12.5px] text-zinc-500 transition-colors hover:bg-zinc-50 hover:text-zinc-800"
            >
              <ChevronRight size={12} className={`text-zinc-400 transition-transform duration-200 ${staleOpen ? 'rotate-90' : ''}`}/>
              <span>{L('可能过时', 'Possibly stale')}</span>
              <span className="tabular-nums text-zinc-400">{stale.length}</span>
              <span className="flex-1"/>
              <span className="text-zinc-400">{L(`超过 ${inbox.snapshot?.staleAfterTurns ?? 6} 轮未答，已沉底`, `No reply for ${inbox.snapshot?.staleAfterTurns ?? 6}+ turns`)}</span>
            </button>
            {staleOpen && (
              <div className="ui-inbox-stale">
                {stale.map(card => {
                  const key = cardKey(card);
                  return (
                    <InboxItem
                      key={key}
                      card={card}
                      stale
                      focused={focusKey === key}
                      showFocusBar={mode !== 'sheet'}
                      draft={drafts[key]}
                      submitState={submitStateOf(key)}
                      errorMessage={failedCardErrors[key]}
                      onFocus={() => onFocusKeyChange(key)}
                      onDraft={next => inbox.setDraft(card, next)}
                      onLocate={() => onLocate(card)}
                      onSkip={() => onSkip(card)}
                      onSendOne={() => onSendOne(card)}
                      sending={sending}
                    />
                  );
                })}
                <div className="px-5 pb-3.5">
                  <button type="button" data-testid="decision-inbox-skip-all" disabled={sending} onClick={() => onSkipAll(stale)} className="rounded-md px-1.5 py-1 text-[12px] text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-45">
                    {L('全部跳过', 'Skip all')}
                  </button>
                </div>
              </div>
            )}
          </>
        )}
        {active.length > 0 && mode !== 'sheet' && (
          <div className="flex flex-wrap gap-3.5 px-5 py-3 text-[11.5px] text-zinc-400">
            <span>↑↓ {L('切换', 'move')}</span>
            <span>1–9 {L('作答', 'answer')}</span>
            <span>{mod}↵ {L('发送', 'send')}</span>
            <span>Esc {L('关闭', 'close')}</span>
          </div>
        )}
      </div>
      {(visible.length > 0 || ready.length > 0 || sending) && (
        <footer className="shrink-0 border-t border-zinc-200 bg-canvas px-4 pb-3 pt-2.5 sm:pl-5" style={{ paddingBottom: mode === 'sheet' ? 'max(12px, env(safe-area-inset-bottom))' : undefined }}>
          {noteOpen && (
            <textarea
              autoFocus
              rows={1}
              disabled={sending}
              value={note}
              onChange={event => setNote(event.target.value)}
              placeholder={L('给这批决定附一句说明（可选）', 'Add one note for this batch (optional)')}
              className="ui-pop-in mb-2.5 block w-full resize-none border-0 border-b border-zinc-200 bg-transparent pb-2 pt-1 text-[13.5px] leading-[1.55] text-zinc-900 outline-none placeholder:text-zinc-400 focus:border-zinc-500 disabled:opacity-50 max-sm:text-[16px]"
            />
          )}
          <div className="flex items-center gap-1.5">
            {sending && batchProgress ? (
              <span
                role="status"
                aria-live="polite"
                data-testid="decision-inbox-progress"
                className="mr-1.5 inline-flex items-center gap-1.5 text-[12.5px] tabular-nums text-zinc-600"
              >
                <Spinner size={12} className="text-zinc-500" label={L('正在提交', 'Submitting')}/>
                <span>
                  {batchProgress.total > 1
                    ? L(`正在提交 ${batchProgress.completed} / ${batchProgress.total} 项`, `Submitting ${batchProgress.completed} / ${batchProgress.total}`)
                    : L('正在提交 1 项…', 'Submitting 1 item…')}
                </span>
              </span>
            ) : (
              <span className="mr-1.5 inline-flex items-center gap-1 text-[12.5px] text-zinc-500" aria-label={L(`已填 ${visibleReady} / ${visible.length}`, `${visibleReady} of ${visible.length} ready`)}>
                {visible.slice(0, 10).map(card => (
                  <i key={cardKey(card)} className={`h-1.5 w-1.5 rounded-full transition-colors ${isDraftComplete(card, drafts[cardKey(card)]) ? 'bg-zinc-900' : 'bg-zinc-300'}`}/>
                ))}
                <span className="ml-1.5 tabular-nums">{L(`已填 ${visibleReady} / ${visible.length}`, `${visibleReady} / ${visible.length} ready`)}</span>
              </span>
            )}
            <span className="flex-1"/>
            <button type="button" disabled={sending} onClick={() => setNoteOpen(value => !value)} className="h-8 rounded-lg px-2 text-[12.5px] text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-45">
              {noteOpen ? L('收起附言', 'Hide note') : L('附言', 'Note')}
            </button>
            <button
              type="button"
              data-testid="decision-inbox-send"
              disabled={!ready.length || sending}
              aria-busy={sending || undefined}
              onClick={sendBatch}
              className="inline-flex h-8 items-center gap-1.5 rounded-[9px] bg-accent px-3.5 text-[13px] font-medium tabular-nums text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-55"
            >
              {sending && <Spinner size={13} className="text-current opacity-85" label={L('正在发送', 'Sending')}/>}
              <span>
                {sending
                  ? formatDecisionBatchProgressLabel(batchProgress, L)
                  : ready.length
                    ? L(`发送 ${ready.length} 项`, `Send ${ready.length}`)
                    : L('发送', 'Send')}
              </span>
              {!sending && mode !== 'sheet' && <kbd className="font-sans text-[11px] opacity-55">{mod}↵</kbd>}
            </button>
          </div>
        </footer>
      )}
    </section>
  );

  if (mode === 'docked') return body;
  const scrim = (
    <div
      aria-hidden="true"
      onClick={onClose}
      className={mode === 'sheet' ? 'ui-overlay-in fixed inset-0 z-[69] bg-scrim/30' : 'ui-overlay-in absolute inset-0 z-30 bg-scrim/10'}
    />
  );
  if (mode === 'sheet') return createPortal(<>{scrim}{body}</>, document.body);
  return <>{scrim}{body}</>;
}

function InboxItem({
  card,
  first = false,
  stale = false,
  focused,
  showFocusBar = true,
  draft,
  sending,
  submitState,
  errorMessage,
  onFocus,
  onDraft,
  onLocate,
  onSkip,
  onSendOne
}: {
  card: DecisionInboxCard;
  first?: boolean;
  stale?: boolean;
  focused: boolean;
  showFocusBar?: boolean;
  draft?: InboxDraft;
  sending: boolean;
  submitState?: 'submitting' | 'collapsing';
  errorMessage?: string;
  onFocus(): void;
  onDraft(next: InboxDraft): void;
  onLocate(): void;
  onSkip(): void;
  onSendOne(): void;
}) {
  const L = useBi();
  const complete = isDraftComplete(card, draft);
  const cardBusy = Boolean(submitState);
  const keyQid = focused && !cardBusy ? keyQuestionId(card, draft) : undefined;
  const base = draft ?? emptyDraft();
  const stewardProposal = stewardProposalOf(card);
  const risk = stewardProposal
    ? selectedProposalRisk(stewardProposal, base.selectedWorkstreamIds, base.archiveLinkedSessions)
    : card.kind === 'confirm' ? confirmSpec(card)?.risk ?? card.risk : undefined;
  return (
    <div
      className="ui-inbox-card-shell"
      data-collapsing={submitState === 'collapsing' ? 'true' : undefined}
    >
      <article
        data-inbox-card={cardKey(card)}
        data-testid="decision-inbox-card"
        data-source={card.source ?? 'session'}
        data-submit-state={submitState}
        data-submit-error={errorMessage ? 'true' : undefined}
        aria-busy={cardBusy || undefined}
        onPointerDown={onFocus}
        onFocusCapture={onFocus}
        className={`group/card relative scroll-m-3 px-5 transition-colors ${first ? 'pt-1.5' : 'border-t border-zinc-200'} ${cardBusy ? 'bg-zinc-50/70 py-3' : 'py-4'} ${stale && !focused && !cardBusy ? 'opacity-60 hover:opacity-100 focus-within:opacity-100' : ''}`}
      >
        {focused && showFocusBar && !cardBusy && <span aria-hidden="true" className={`absolute left-0 w-0.5 rounded-r bg-zinc-900 ${first ? 'bottom-3.5 top-1.5' : 'bottom-3.5 top-3.5'}`}/>}
        <div className="flex min-h-5 min-w-0 items-center gap-1.5 text-[12px] text-zinc-400">
          <span className="shrink-0 tabular-nums">
            {stewardProposal
              ? L('看板管家 · Agentic 完结', 'Board steward · Agentic')
              : stale
                ? L(`第 ${Math.max(1, card.turnIndex)} 轮 · 已过 ${card.distance} 轮`, `Turn ${Math.max(1, card.turnIndex)} · ${card.distance} turns ago`)
                : card.distance === 0
                  ? L(`第 ${Math.max(1, card.turnIndex)} 轮 · 最新`, `Turn ${Math.max(1, card.turnIndex)} · latest`)
                  : L(`第 ${Math.max(1, card.turnIndex)} 轮 · ${card.distance} 轮前`, `Turn ${Math.max(1, card.turnIndex)} · ${card.distance} ${card.distance === 1 ? 'turn' : 'turns'} ago`)}
          </span>
          {card.workstreamTitle && <><span className="shrink-0">·</span><span className="min-w-0 truncate">{card.workstreamTitle}</span></>}
          {risk && risk !== 'low' && (
            <span className={`inline-flex shrink-0 items-center gap-1 ${risk === 'high' ? 'text-red-600 dark:text-red-400' : 'ui-attn-text'}`}>
              <span className="shrink-0 text-zinc-400">·</span>
              <i className={`h-1.5 w-1.5 rounded-full ${risk === 'high' ? 'bg-red-500' : 'ui-attn-dot'}`}/>
              {risk === 'high' ? L('高风险', 'High risk') : L('中风险', 'Medium risk')}
            </span>
          )}
          <span className="flex-1"/>
          {!cardBusy && (
            <span className="-mr-2 inline-flex shrink-0 opacity-0 transition-opacity group-hover/card:opacity-100 group-focus-within/card:opacity-100 max-sm:opacity-100" style={focused ? { opacity: 1 } : undefined}>
              <HoverTooltip content={stewardProposal ? L('查看管家实时 Trace', 'View steward live trace') : L('在对话中定位原卡片', 'Locate the original card')}>
                <button type="button" data-testid="decision-inbox-locate" onClick={onLocate} className="inline-flex h-[22px] items-center gap-1 rounded-md px-1.5 text-[12px] text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800">
                  <CornerUpLeft size={12}/>{stewardProposal ? L('Trace', 'Trace') : L('定位', 'Locate')}
                </button>
              </HoverTooltip>
              <HoverTooltip content={stewardProposal ? L('暂不执行：不修改任何事项、0 token', 'Dismiss: no changes, zero tokens') : L('跳过：不触发 AI、0 token', 'Skip: no AI turn, zero tokens')}>
                <button type="button" data-testid="decision-inbox-skip" disabled={sending} onClick={onSkip} className="inline-flex h-[22px] items-center rounded-md px-1.5 text-[12px] text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-45">
                  {L('跳过', 'Skip')}
                </button>
              </HoverTooltip>
            </span>
          )}
        </div>
        <h3 className={`mb-0.5 mt-0.5 flex items-center gap-2 text-[15px] font-semibold tracking-tight ${cardBusy ? 'text-zinc-500' : 'text-zinc-900'}`}>
          <span className="min-w-0 flex-1">{card.title}</span>
          {cardBusy ? (
            <span
              data-testid="decision-inbox-card-submitting"
              className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-zinc-100 px-2 py-0.5 text-[11.5px] font-medium text-zinc-600"
            >
              {submitState === 'collapsing'
                ? <Check size={11} strokeWidth={2.6} aria-hidden="true"/>
                : <Spinner size={11} className="text-current" label={L('提交中', 'Submitting')}/>}
              <span>{submitState === 'collapsing' ? L('已提交', 'Sent') : L('提交中…', 'Submitting…')}</span>
            </span>
          ) : complete ? (
            <span className="ui-pop-in grid h-4 w-4 shrink-0 place-items-center rounded-full bg-zinc-900 text-white"><Check size={11} strokeWidth={2.6}/></span>
          ) : null}
        </h3>
        {errorMessage && !cardBusy && (
          <div
            role="alert"
            data-testid="decision-inbox-card-error"
            className="mt-2 flex items-start gap-1.5 rounded-lg border border-red-200 bg-red-50/80 px-2.5 py-1.5 text-[12px] leading-[1.45] text-red-700 dark:border-red-500/35 dark:bg-red-950/35 dark:text-red-300"
          >
            <AlertCircle size={13} className="mt-0.5 shrink-0"/>
            <span className="min-w-0 flex-1 break-words">{errorMessage}</span>
          </div>
        )}
        <div className="ui-inbox-card-body" data-folded={cardBusy ? 'true' : undefined}>
          <div className="-mx-3 px-3">
            <CardBody
              card={card}
              draft={base}
              keyQid={keyQid}
              focused={focused}
              isMobilePanel={!showFocusBar}
              sending={sending}
              disabled={cardBusy}
              onDraft={onDraft}
              onLocate={onLocate}
              onSendOne={onSendOne}
            />
            {complete && !cardBusy && (
              <div className="-mb-1.5 -mr-2 mt-1.5 flex justify-end">
                <button type="button" data-testid="decision-inbox-send-one" disabled={sending} onClick={onSendOne} className="rounded-md px-2 py-1 text-[12px] text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-40">
                  {isStewardProposalCard(card) ? L('立即执行这一项', 'Apply just this one') : L('单独发送这一项', 'Send just this one')}
                </button>
              </div>
            )}
          </div>
        </div>
      </article>
    </div>
  );
}

function CardBody({ card, draft, keyQid, focused, isMobilePanel, sending, disabled = false, onDraft, onLocate, onSendOne }: {
  card: DecisionInboxCard;
  draft: InboxDraft;
  keyQid?: string;
  focused: boolean;
  isMobilePanel: boolean;
  sending: boolean;
  disabled?: boolean;
  onDraft(next: InboxDraft): void;
  onLocate(): void;
  onSendOne(): void;
}) {
  const L = useBi();
  const locale = useLocale();
  const isTouchOrMobile = useIsTouchOrMobile();
  const isMobileInput = isMobilePanel || isTouchOrMobile;
  const askBodyRef = useRef<HTMLDivElement>(null);
  const imeGuardsRef = useRef<Map<string, CompositionGuard>>(new Map());
  const getImeGuard = (questionId: string): CompositionGuard => {
    let guard = imeGuardsRef.current.get(questionId);
    if (!guard) {
      guard = createCompositionGuard();
      imeGuardsRef.current.set(questionId, guard);
    }
    return guard;
  };
  const [incompleteHint, setIncompleteHint] = useState<string | null>(null);
  if (card.kind === 'confirm') {
    const spec = confirmSpec(card);
    if (!spec) return null;
    const proposal = stewardProposalOf(card);
    const selectedIds = proposal ? selectedProposalWorkstreamIds(proposal, draft.selectedWorkstreamIds) : [];
    const archiveLinked = proposal ? (draft.archiveLinkedSessions ?? Boolean(proposal.archiveLinkedSessions)) : false;
    const liveRisk = proposal ? selectedProposalRisk(proposal, selectedIds, archiveLinked) : spec.risk;
    const confirmLabel = proposal && proposal.kind === 'close_workstreams'
      ? liveRisk === 'high'
        ? L(`确认风险并完结 (${selectedIds.length})`, `Confirm risk & close (${selectedIds.length})`)
        : L(`确认完结 (${selectedIds.length})`, `Confirm close (${selectedIds.length})`)
      : spec.confirmLabel;
    const emptyCloseSelection = Boolean(proposal && proposal.kind === 'close_workstreams' && selectedIds.length === 0);
    return (
      <div>
        {spec.summary && <p className="mb-2 mt-2 text-[13.5px] leading-[1.6] text-zinc-600">{spec.summary}</p>}
        {proposal ? (
          <div className="mb-3">
            <StewardProposalItemsList
              proposal={proposal}
              selectedIds={selectedIds}
              archiveLinkedSessions={archiveLinked}
              compact
              disabled={disabled}
              onSelectedIdsChange={next => onDraft({ ...draft, selectedWorkstreamIds: next })}
              onArchiveLinkedChange={next => onDraft({ ...draft, archiveLinkedSessions: next })}
            />
          </div>
        ) : (
          spec.details.length > 0 && (
            <dl className="mb-2.5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3.5 gap-y-1 text-[13px]">
              {spec.details.map(item => (
                <div key={item.label} className="contents">
                  <dt className="text-zinc-400">{item.label}</dt>
                  <dd className="break-words text-zinc-800">{item.value}</dd>
                </div>
              ))}
            </dl>
          )
        )}
        {spec.command && <pre className="mb-3 whitespace-pre-wrap break-all rounded-lg border border-zinc-200 bg-[rgb(var(--code-bg))] px-3 py-2 font-mono text-[12px] leading-[1.6] text-zinc-600">{spec.command}</pre>}
        <div className="flex flex-wrap items-center gap-3">
          <div role="radiogroup" aria-label={L('决定', 'Decision')} className="inline-flex gap-0.5 rounded-[10px] bg-zinc-100 p-0.5">
            {(['confirm', 'cancel'] as const).map((decision, index) => {
              const disabledConfirm = disabled || (decision === 'confirm' && emptyCloseSelection);
              return (
                <button
                  key={decision}
                  type="button"
                  role="radio"
                  disabled={disabledConfirm}
                  aria-checked={draft.decision === decision}
                  data-testid={`decision-inbox-radio-${decision}`}
                  onClick={() => onDraft({ ...draft, decision })}
                  className={`h-7 rounded-lg px-3 text-[13px] transition-colors disabled:opacity-40 ${
                    draft.decision === decision
                      ? decision === 'confirm'
                        ? liveRisk === 'high' ? 'bg-red-600 font-medium text-white' : 'bg-accent font-medium text-accent-fg'
                        : 'bg-white font-medium text-zinc-900 shadow-[0_1px_2px_rgba(0,0,0,.08)] dark:bg-zinc-300/35'
                      : 'text-zinc-600 hover:text-zinc-900'
                  }`}
                >
                  {decision === 'confirm' ? confirmLabel : spec.cancelLabel}
                  {focused && !disabled && <kbd className="ml-1.5 font-sans text-[11px] opacity-50 max-sm:hidden">{index + 1}</kbd>}
                </button>
              );
            })}
          </div>
          {spec.allowComment && (
            <input
              disabled={disabled}
              value={draft.comment ?? ''}
              onChange={event => onDraft({ ...draft, comment: event.target.value })}
              placeholder={spec.commentPlaceholder || L('补充条件（可选）', 'Extra condition (optional)')}
              className="min-w-0 flex-1 basis-full border-0 border-b border-zinc-200 bg-transparent py-1.5 text-[13.5px] text-zinc-900 outline-none placeholder:text-zinc-400 focus:border-zinc-500 disabled:opacity-50 max-sm:text-[16px]"
            />
          )}
        </div>
      </div>
    );
  }
  if (card.kind === 'declarative') {
    const spec = declarativeSpec(card);
    if (!spec) return null;
    if (!canAnswerInline(card)) {
      return (
        <div className="mt-1.5 text-[13px] text-zinc-500">
          {spec.summary && <p className="mb-2 leading-[1.6] text-zinc-600">{spec.summary}</p>}
          <button type="button" onClick={onLocate} className="rounded-md px-0 text-[12.5px] text-zinc-500 underline decoration-zinc-300 underline-offset-4 hover:text-zinc-800">
            {L('这张卡需要填写表单，去对话里作答', 'This card has a form — answer it in the conversation')}
          </button>
        </div>
      );
    }
    return (
      <div className="mt-1.5">
        {spec.summary && <p className="mb-2.5 text-[13.5px] leading-[1.6] text-zinc-600">{spec.summary}</p>}
        <div className="-mx-2.5 grid gap-px">
          {spec.actions.map((action, index) => (
            <OptionRow key={action.value} disabled={disabled} selected={draft.action === action.value} label={action.label} hint={focused && !disabled ? String(index + 1) : undefined} onSelect={() => onDraft({ ...draft, action: action.value })}/>
          ))}
        </div>
      </div>
    );
  }
  const spec = askSpec(card);
  if (!spec) return null;
  const complete = isDraftComplete(card, draft);
  const multiQuestion = spec.questions.length > 1;
  const answeredCount = spec.questions.filter(q => (draft.answers[q.id]?.length ?? 0) > 0 || Boolean(draft.other[q.id]?.trim())).length;
  const updateDraft = (next: InboxDraft) => {
    if (incompleteHint) setIncompleteHint(null);
    onDraft(next);
  };
  const handleIncompleteEnter = (currentQuestionId: string) => {
    if (sending) return;
    setIncompleteHint(formatAskIncompleteHint({
      remaining: spec.questions.length - answeredCount,
      multiQuestion,
      locale
    }));
    if (multiQuestion) {
      const nextUnanswered = spec.questions.find(q => !((draft.answers[q.id]?.length ?? 0) > 0 || Boolean(draft.other[q.id]?.trim())));
      if (nextUnanswered && nextUnanswered.id !== currentQuestionId) {
        focusAskQuestionControl(askBodyRef.current, nextUnanswered.id, 'data-inbox-question');
      }
    }
  };
  return (
    <div ref={askBodyRef}>
      {spec.questions.map(question => {
        const isOtherOnly = question.options.length === 0 && question.allowOther;
        return (
          <div key={question.id} data-inbox-question={question.id} className="mt-3">
            <div className="mb-1 text-[13.5px] text-zinc-600">{question.prompt}</div>
            {question.options.length > 0 && (
              <div role={question.multi ? 'group' : 'radiogroup'} className="-mx-2.5 grid gap-px">
                {question.options.map((option, index) => (
                  <OptionRow
                    key={option.value}
                    disabled={disabled}
                    multi={question.multi}
                    selected={(draft.answers[question.id] ?? []).includes(option.value)}
                    label={option.label}
                    description={option.description}
                    recommended={option.recommended}
                    hint={keyQid === question.id ? String(index + 1) : undefined}
                    onSelect={() => updateDraft(pickOption(card, draft, question.id, option.value))}
                  />
                ))}
              </div>
            )}
            {question.allowOther && (
              <textarea
                rows={isMobileInput ? 1 : 2}
                disabled={disabled}
                data-ask-other-input={question.id}
                value={draft.other[question.id] ?? ''}
                onChange={event => {
                  const el = event.currentTarget;
                  el.style.height = 'auto';
                  el.style.height = `${Math.min(el.scrollHeight, 144)}px`;
                  updateDraft({ ...draft, other: { ...draft.other, [question.id]: el.value } });
                }}
                onCompositionStart={() => getImeGuard(question.id).start()}
                onCompositionEnd={() => getImeGuard(question.id).end()}
                onKeyDown={event => {
                  const action = classifyAskOtherKeyDown(
                    {
                      key: event.key,
                      shiftKey: event.shiftKey,
                      metaKey: event.metaKey,
                      ctrlKey: event.ctrlKey,
                      altKey: event.altKey,
                      isComposing: event.nativeEvent.isComposing,
                      keyCode: event.keyCode
                    },
                    {
                      guard: getImeGuard(question.id),
                      isMobile: isMobileInput,
                      canSubmit: !sending && !disabled && complete,
                      modEnterAction: 'bubble'
                    }
                  );
                  if (action.type === 'ignore') {
                    if (action.preventDefault) event.preventDefault();
                    event.stopPropagation();
                    return;
                  }
                  if (action.type === 'mod-enter-bubble') return;
                  if (action.type === 'submit') {
                    event.preventDefault();
                    event.stopPropagation();
                    if (incompleteHint) setIncompleteHint(null);
                    onSendOne();
                    return;
                  }
                  if (action.type === 'incomplete') {
                    event.preventDefault();
                    event.stopPropagation();
                    handleIncompleteEnter(question.id);
                  }
                }}
                aria-label={L(`${question.prompt} - 自定义回答`, `${question.prompt} - Custom answer`)}
                placeholder={resolveAskOtherPlaceholder({
                  customPlaceholder: question.otherPlaceholder,
                  isOtherOnly,
                  isMobile: isMobileInput,
                  locale
                })}
                className="mt-1.5 block max-h-36 w-full resize-none border-0 border-b border-zinc-200 bg-transparent py-1.5 text-[13px] leading-[1.45] text-zinc-900 outline-none placeholder:text-zinc-400 focus:border-zinc-500 disabled:opacity-50 max-sm:text-[16px]"
              />
            )}
          </div>
        );
      })}
      {incompleteHint && (
        <div
          role="status"
          aria-live="polite"
          data-ask-incomplete-hint=""
          className="mt-2 text-[12px] font-medium text-amber-700 dark:text-amber-300"
        >
          {incompleteHint}
        </div>
      )}
    </div>
  );
}

function OptionRow({ selected, disabled = false, multi = false, label, description, recommended, hint, onSelect }: {
  selected: boolean;
  disabled?: boolean;
  multi?: boolean;
  label: string;
  description?: string;
  recommended?: boolean;
  hint?: string;
  onSelect(): void;
}) {
  const L = useBi();
  return (
    <button
      type="button"
      role={multi ? 'checkbox' : 'radio'}
      disabled={disabled}
      aria-checked={selected}
      onClick={onSelect}
      className="flex w-full items-start gap-2.5 rounded-[9px] px-2.5 py-[7px] text-left transition-colors hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-50"
    >
      <span className={`relative mt-[3px] h-[15px] w-[15px] shrink-0 border-[1.5px] transition-colors ${multi ? 'rounded' : 'rounded-full'} ${selected ? 'border-zinc-900' : 'border-zinc-400'}`}>
        {selected && <span className={`ui-pop-in absolute inset-[2.5px] bg-zinc-900 ${multi ? 'rounded-[2px]' : 'rounded-full'}`}/>}
      </span>
      <span className="min-w-0 flex-1">
        <span className={`text-[14px] text-zinc-900 ${selected ? 'font-medium' : ''}`}>{label}</span>
        {recommended && <span className="ml-2 text-[11.5px] text-zinc-400">{L('推荐', 'Recommended')}</span>}
        {description && <span className="mt-px block text-[12.5px] leading-[1.5] text-zinc-500">{description}</span>}
      </span>
      {hint && <kbd className="mt-0.5 grid h-[18px] w-[18px] shrink-0 place-items-center rounded-[5px] border border-zinc-200 font-sans text-[11px] text-zinc-400 max-sm:hidden">{hint}</kbd>}
    </button>
  );
}
