import { memo, useMemo, useState } from 'react';
import { AlertCircle, Check, CheckCircle2, ChevronRight, MoreHorizontal, RefreshCw, X } from 'lucide-react';
import type { DecisionInboxCard, StewardApplyProposalInput } from '@agent-dock/agent-dock-shared';
import { useBi, useLocale } from '../i18n';
import { Spinner } from '../Loaders';
import { resolveAskOtherPlaceholder } from '../ask-user-question-input';
import { StewardProposalItemsList } from '../copilot-hub/StewardProposalCard';
import {
  askSpec,
  canAnswerInline,
  cardKey,
  confirmSpec,
  declarativeSpec,
  emptyDraft,
  isDraftComplete,
  pickOption,
  selectedProposalRisk,
  selectedProposalWorkstreamIds,
  stewardProposalOf,
  type InboxDraft
} from '../decision-inbox/inbox-model';
import {
  formatDecisionBatchProgressLabel,
  type DecisionInboxController
} from '../decision-inbox/useDecisionInbox';
import { useHoldToConfirm } from './gestures';
import { SwipeRow } from './SwipeRow';
import { useMobileSheetStore } from './sheet-store';
import { blurActiveEditableElement } from '../mobile-ui';

export interface RecentMobileDecision {
  key: string;
  title: string;
  summary: string;
}

/**
 * Standalone Mobile Decisions Tab Page (`待拍板`, NOT a stacked Sheet):
 * - Hairline-separated cards with >= 48px touch option rows and left-swipe Skip (0 token + undoable toast).
 * - Sticky bottom batch send bar docked right above the TabBar.
 * - Warm 0-card Empty State with Back to Chat, Refresh, and Recent Answered / Auto-Cleared summary.
 */
export const MobileDecisionsPage = memo(function MobileDecisionsPage({
  sessionId,
  inbox,
  recentAnswered,
  onGoChat,
  onLocateCard,
  onSkipCard,
  onSkipAllCards,
  onSendBatch,
  onDirectApplySteward
}: {
  sessionId?: string;
  inbox: DecisionInboxController;
  recentAnswered: readonly RecentMobileDecision[];
  onGoChat(): void;
  onLocateCard(card: DecisionInboxCard): void;
  onSkipCard(card: DecisionInboxCard): void;
  onSkipAllCards(cards: DecisionInboxCard[]): void;
  onSendBatch(cards: DecisionInboxCard[], note?: string, options?: { onAllSucceeded?: () => void }): void;
  onDirectApplySteward(card: DecisionInboxCard, input: StewardApplyProposalInput): void;
}) {
  const L = useBi();
  const [staleOpen, setStaleOpen] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState('');

  const { active, stale, drafts, ready } = inbox;
  const batchProgress = inbox.batchProgress ?? null;
  const failedCardErrors = inbox.failedCardErrors ?? {};
  const visible = useMemo(() => [...active, ...(staleOpen ? stale : [])], [active, stale, staleOpen]);
  const visibleReady = useMemo(
    () => visible.filter(card => isDraftComplete(card, drafts[cardKey(card)])).length,
    [drafts, visible]
  );
  const sending = inbox.batch.isPending || Boolean(batchProgress);
  const submitStateOf = (key: string): 'submitting' | 'collapsing' | undefined => {
    if (batchProgress?.collapsingKeys.has(key)) return 'collapsing';
    if (batchProgress?.submittingKeys.has(key)) return 'submitting';
    return undefined;
  };

  const openMoreSheet = () => {
    useMobileSheetStore.getState().openSheet({
      id: 'inbox-more',
      title: L('待拍板', 'Decisions'),
      testId: 'mobile-inbox-more-sheet',
      content: (
        <div className="flex flex-col divide-y divide-zinc-200/70">
          <button
            type="button"
            disabled={active.length === 0 || sending}
            onClick={() => {
              useMobileSheetStore.getState().closeSheet();
              onSkipAllCards(active);
            }}
            className="flex min-h-[52px] w-full items-center gap-3 text-left text-[15.5px] text-zinc-900 active:bg-zinc-100 disabled:opacity-40"
          >
            <X size={19} className="text-zinc-500"/>
            <span className="flex-1">{L('全部跳过', 'Skip all')}</span>
            <span className="text-[13px] text-zinc-400">0 token</span>
          </button>
          <button
            type="button"
            onClick={() => {
              useMobileSheetStore.getState().closeSheet();
              inbox.refresh();
            }}
            className="flex min-h-[52px] w-full items-center gap-3 text-left text-[15.5px] text-zinc-900 active:bg-zinc-100"
          >
            <RefreshCw size={19} className="text-zinc-500"/>
            <span className="flex-1">{L('刷新待拍板', 'Refresh decisions')}</span>
          </button>
        </div>
      )
    });
  };

  const handleSend = () => {
    if (!ready.length || sending) return;
    onSendBatch(ready, noteOpen ? note : undefined, {
      onAllSucceeded: () => {
        setNote('');
        setNoteOpen(false);
      }
    });
  };

  const subtitle = sending && batchProgress
    ? batchProgress.total > 1
      ? L(`正在提交 ${batchProgress.completed} / ${batchProgress.total} 项`, `Submitting ${batchProgress.completed} / ${batchProgress.total}`)
      : L('正在提交 1 项…', 'Submitting 1 item…')
    : active.length > 0
      ? L(`${active.length} 项等你 · 已填 ${visibleReady}`, `${active.length} waiting · ${visibleReady} ready`)
      : !sessionId
        ? L('当前无待拍板项', 'No pending decisions')
        : L('全部处理完了', 'All caught up');

  return (
    <section
      data-testid="mobile-inbox-page"
      className="flex h-full min-h-0 flex-col bg-canvas text-zinc-900"
    >
      <header className="ui-phone-large-head shrink-0 bg-canvas px-4 pb-2">
        <div className="flex h-11 items-center gap-2">
          <h1 className="m-0 flex-1 text-[30px] font-bold tracking-[-0.02em] text-zinc-900">
            {L('待拍板', 'Decisions')}
          </h1>
          <button
            type="button"
            data-testid="mobile-inbox-more-btn"
            onClick={openMoreSheet}
            aria-label={L('待拍板更多操作', 'More decision actions')}
            className="-mr-2 grid h-11 w-11 shrink-0 place-items-center rounded-xl text-zinc-600 active:bg-zinc-100"
          >
            <MoreHorizontal size={22}/>
          </button>
        </div>
        <div className="mt-0.5 text-[13px] tabular-nums text-zinc-500">{subtitle}</div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {active.length === 0 ? (
          <div data-testid="mobile-inbox-empty" className="flex flex-col items-center px-6 pb-8 pt-16 text-center">
            <div className="mb-4 grid h-16 w-16 place-items-center rounded-full bg-zinc-100 text-zinc-500">
              <CheckCircle2 size={30} strokeWidth={1.6}/>
            </div>
            <h2 className="m-0 text-[19px] font-semibold tracking-tight text-zinc-900">
              {L('都拍板完了', 'All decisions cleared')}
            </h2>
            <p className="mt-1.5 max-w-[280px] text-[14.5px] leading-[1.55] text-zinc-500">
              {L(
                '新的确认卡与询问卡会出现在这里，也会在「对话」输入框上方轻轻提醒你。',
                'New question and confirmation cards will appear here and quietly above the chat input.'
              )}
            </p>
            <div className="mt-5 flex items-center gap-3">
              <button
                type="button"
                data-testid="mobile-inbox-empty-go-chat"
                onClick={onGoChat}
                className="inline-flex h-11 items-center gap-1 rounded-xl bg-accent px-4 text-[14.5px] font-semibold text-accent-fg active:opacity-85"
              >
                <span>{L('回到对话', 'Back to Chat')}</span>
                <ChevronRight size={16}/>
              </button>
              <button
                type="button"
                data-testid="mobile-inbox-empty-refresh"
                disabled={inbox.query.isFetching}
                onClick={() => inbox.refresh()}
                className="inline-flex h-11 items-center gap-1.5 rounded-xl border border-zinc-200 px-3.5 text-[14px] font-medium text-zinc-700 active:bg-zinc-100 disabled:opacity-45"
              >
                <RefreshCw size={14} className={inbox.query.isFetching ? 'animate-spin' : ''}/>
                <span>{L('刷新', 'Refresh')}</span>
              </button>
            </div>

            {(recentAnswered.length > 0 || (inbox.snapshot?.invalidated.length ?? 0) > 0) && (
              <div
                data-testid="mobile-inbox-recent-summary"
                className="mt-7 w-full rounded-2xl bg-zinc-100/80 px-3.5 py-1 text-left"
              >
                {recentAnswered.slice(0, 5).map(item => (
                  <div
                    key={item.key}
                    className="flex items-center gap-2.5 border-t border-zinc-200/70 py-2.5 text-[13.5px] text-zinc-500 first:border-t-0"
                  >
                    <Check size={14} className="shrink-0 text-zinc-400"/>
                    <span className="min-w-0 flex-1 truncate">
                      <b className="font-medium text-zinc-800">{item.title}</b> · {item.summary}
                    </span>
                  </div>
                ))}
                {(inbox.snapshot?.invalidated ?? []).slice(0, 4).map(item => (
                  <div
                    key={`${item.pluginId}:${item.instanceId}`}
                    className="flex items-center gap-2.5 border-t border-zinc-200/70 py-2.5 text-[13.5px] text-zinc-500 first:border-t-0"
                  >
                    <Check size={14} className="shrink-0 text-zinc-400"/>
                    <span className="min-w-0 flex-1 truncate">
                      <b className="font-medium text-zinc-800">{item.title || item.instanceId}</b> · {item.reason}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div>
            {active.map(card => {
              const key = cardKey(card);
              return (
                <MobileInboxCardRow
                  key={key}
                  card={card}
                  draft={drafts[key]}
                  sending={sending}
                  submitState={submitStateOf(key)}
                  errorMessage={failedCardErrors[key]}
                  onDraft={next => inbox.setDraft(card, next)}
                  onLocate={() => onLocateCard(card)}
                  onSkip={() => onSkipCard(card)}
                  onDirectApplySteward={input => onDirectApplySteward(card, input)}
                />
              );
            })}
            <p className="px-4 py-4 text-center text-[12.5px] text-zinc-400">
              {L('左滑卡片可跳过 · 跳过不消耗 token', 'Swipe left on a card to skip · 0 tokens')}
            </p>
          </div>
        )}

        {stale.length > 0 && (
          <div className="border-t border-zinc-200">
            <button
              type="button"
              data-testid="mobile-inbox-stale-toggle"
              aria-expanded={staleOpen}
              onClick={() => setStaleOpen(v => !v)}
              className="flex min-h-[48px] w-full items-center gap-2 px-4 text-left text-[13.5px] text-zinc-500 active:bg-zinc-100"
            >
              <ChevronRight size={15} className={`transition-transform ${staleOpen ? 'rotate-90' : ''}`}/>
              <span>{L('可能过时', 'Possibly stale')}</span>
              <span className="tabular-nums text-zinc-400">{stale.length}</span>
              <span className="flex-1"/>
              <span className="text-[12px] text-zinc-400">
                {L(`超过 ${inbox.snapshot?.staleAfterTurns ?? 6} 轮`, `${inbox.snapshot?.staleAfterTurns ?? 6}+ turns`)}
              </span>
            </button>
            {staleOpen && (
              <div className="opacity-85">
                {stale.map(card => {
                  const key = cardKey(card);
                  return (
                    <MobileInboxCardRow
                      key={key}
                      card={card}
                      stale
                      draft={drafts[key]}
                      sending={sending}
                      submitState={submitStateOf(key)}
                      errorMessage={failedCardErrors[key]}
                      onDraft={next => inbox.setDraft(card, next)}
                      onLocate={() => onLocateCard(card)}
                      onSkip={() => onSkipCard(card)}
                      onDirectApplySteward={input => onDirectApplySteward(card, input)}
                    />
                  );
                })}
              </div>
            )}
          </div>
        )}

        <div className="h-6"/>
      </div>

      {visible.length > 0 || ready.length > 0 || sending ? (
        <footer
          data-testid="mobile-inbox-bar"
          className="shrink-0 border-t border-zinc-200 bg-canvas px-4 py-2.5"
          style={{ marginBottom: 'calc(var(--m-tab) + var(--m-sab))' }}
        >
          {noteOpen && (
            <textarea
              data-mobile-keyboard-trigger=""
              rows={2}
              disabled={sending}
              value={note}
              onChange={event => setNote(event.target.value)}
              placeholder={L('给这批决定附一句说明（可选）', 'Add one note for this batch (optional)')}
              className="mb-2.5 block w-full resize-none border-0 border-b border-zinc-200 bg-transparent pb-2 text-[16px] leading-[1.5] text-zinc-900 outline-none placeholder:text-zinc-400 focus:border-zinc-500 disabled:opacity-50"
            />
          )}
          <div className="flex items-center gap-2.5">
            {sending && batchProgress ? (
              <span
                role="status"
                aria-live="polite"
                data-testid="mobile-inbox-progress"
                className="inline-flex items-center gap-1.5 text-[13px] tabular-nums text-zinc-600"
              >
                <Spinner size={13} className="text-zinc-500" label={L('正在提交', 'Submitting')}/>
                <span>
                  {batchProgress.total > 1
                    ? L(`提交中 ${batchProgress.completed} / ${batchProgress.total}`, `Sending ${batchProgress.completed} / ${batchProgress.total}`)
                    : L('提交中…', 'Sending…')}
                </span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 text-[13px] text-zinc-500">
                {visible.slice(0, 8).map(card => (
                  <i
                    key={cardKey(card)}
                    aria-hidden="true"
                    className={`h-[7px] w-[7px] rounded-full transition-colors duration-75 ${
                      isDraftComplete(card, drafts[cardKey(card)]) ? 'bg-zinc-900' : 'bg-zinc-300'
                    }`}
                  />
                ))}
                <span className="ml-1.5 tabular-nums">
                  {L(`已填 ${visibleReady} / ${visible.length}`, `${visibleReady} / ${visible.length}`)}
                </span>
              </span>
            )}
            <span className="flex-1"/>
            <button
              type="button"
              disabled={sending}
              onClick={() => {
                if (noteOpen) blurActiveEditableElement();
                setNoteOpen(v => !v);
              }}
              className="h-11 rounded-xl px-2.5 text-[14px] text-zinc-500 active:bg-zinc-100 disabled:opacity-45"
            >
              {noteOpen ? L('收起', 'Hide') : L('附言', 'Note')}
            </button>
            <button
              type="button"
              data-testid="mobile-inbox-send-btn"
              disabled={!ready.length || sending}
              aria-busy={sending || undefined}
              onClick={handleSend}
              className={`inline-flex h-10 items-center justify-center gap-1.5 rounded-xl px-4 text-[14px] font-semibold tabular-nums transition-opacity active:opacity-85 ${
                sending
                  ? 'bg-accent text-accent-fg opacity-70'
                  : 'bg-accent text-accent-fg disabled:bg-zinc-200 disabled:text-zinc-400'
              }`}
            >
              {sending && <Spinner size={14} className="text-current opacity-85" label={L('正在发送', 'Sending')}/>}
              <span>
                {sending
                  ? formatDecisionBatchProgressLabel(batchProgress, L)
                  : ready.length
                    ? L(`发送 ${ready.length} 项`, `Send ${ready.length}`)
                    : L('发送', 'Send')}
              </span>
            </button>
          </div>
        </footer>
      ) : (
        <div style={{ height: 'calc(var(--m-tab) + var(--m-sab))' }} className="shrink-0"/>
      )}
    </section>
  );
});

const MobileInboxCardRow = memo(function MobileInboxCardRow({
  card,
  stale = false,
  draft,
  sending = false,
  submitState,
  errorMessage,
  onDraft,
  onLocate,
  onSkip,
  onDirectApplySteward
}: {
  card: DecisionInboxCard;
  stale?: boolean;
  draft?: InboxDraft;
  sending?: boolean;
  submitState?: 'submitting' | 'collapsing';
  errorMessage?: string;
  onDraft(next: InboxDraft): void;
  onLocate(): void;
  onSkip(): void;
  onDirectApplySteward(input: StewardApplyProposalInput): void;
}) {
  const L = useBi();
  const locale = useLocale();
  const key = cardKey(card);
  const complete = isDraftComplete(card, draft);
  const cardBusy = Boolean(submitState);
  const base = draft ?? emptyDraft();
  const confirm = confirmSpec(card);
  const ask = askSpec(card);
  const decl = declarativeSpec(card);
  const stewardProposal = stewardProposalOf(card);
  const selectedIds = stewardProposal ? selectedProposalWorkstreamIds(stewardProposal, base.selectedWorkstreamIds) : [];
  const archiveLinked = stewardProposal ? (base.archiveLinkedSessions ?? Boolean(stewardProposal.archiveLinkedSessions)) : false;
  const risk = stewardProposal
    ? selectedProposalRisk(stewardProposal, selectedIds, archiveLinked)
    : confirm?.risk ?? card.risk;
  const isCloseProposal = stewardProposal?.kind === 'close_workstreams';
  const emptyCloseSelection = Boolean(isCloseProposal && selectedIds.length === 0);
  const highRiskHold = Boolean(stewardProposal && risk === 'high');

  const holdConfirm = useHoldToConfirm({
    disabled: sending || cardBusy || emptyCloseSelection,
    onConfirm: () => {
      if (!stewardProposal || emptyCloseSelection) return;
      onDirectApplySteward({
        force: true,
        ...(isCloseProposal ? { workstreamIds: selectedIds, archiveLinkedSessions: archiveLinked } : {}),
        ...(base.comment?.trim() ? { comment: base.comment.trim() } : {})
      });
    }
  });

  return (
    <div
      className="ui-inbox-card-shell"
      data-collapsing={submitState === 'collapsing' ? 'true' : undefined}
    >
      <SwipeRow
        rowId={`inbox:${key}`}
        actions={cardBusy ? [] : [
          {
            id: 'skip',
            label: L('跳过', 'Skip'),
            icon: <X size={18}/>,
            tone: 'muted',
            testId: `mobile-inbox-skip-${card.instanceId}`,
            onSelect: onSkip
          }
        ]}
      >
        <article
          data-testid="mobile-inbox-card"
          data-inbox-card={key}
          data-source={card.source ?? 'session'}
          data-submit-state={submitState}
          data-submit-error={errorMessage ? 'true' : undefined}
          aria-busy={cardBusy || undefined}
          className={`border-b border-zinc-200/80 px-4 transition-colors ${cardBusy ? 'bg-zinc-50/70 py-3' : 'bg-canvas py-4'}`}
        >
          <div className="mb-1.5 flex items-center gap-1.5 text-[12.5px] text-zinc-500">
            <span className="truncate tabular-nums">
              {stewardProposal
                ? L('看板管家 · Agentic 完结', 'Board steward · Agentic')
                : stale
                  ? L(`第 ${Math.max(1, card.turnIndex)} 轮 · 已过 ${card.distance} 轮`, `Turn ${Math.max(1, card.turnIndex)} · ${card.distance} turns ago`)
                  : card.distance === 0
                    ? L(`第 ${Math.max(1, card.turnIndex)} 轮 · 最新`, `Turn ${Math.max(1, card.turnIndex)} · latest`)
                    : L(`第 ${Math.max(1, card.turnIndex)} 轮 · ${card.distance} 轮前`, `Turn ${Math.max(1, card.turnIndex)} · ${card.distance}t ago`)}
              {card.workstreamTitle ? ` · ${card.workstreamTitle}` : ''}
            </span>
            {risk === 'high' && (
              <span className="inline-flex shrink-0 items-center gap-1 font-medium text-red-600 dark:text-red-400">
                <i aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-red-500"/>
                {L('高风险', 'High risk')}
              </span>
            )}
            {!cardBusy && (
              <button
                type="button"
                data-testid={`mobile-inbox-locate-${card.instanceId}`}
                onClick={onLocate}
                className="ml-auto inline-flex h-8 shrink-0 items-center gap-0.5 rounded-lg px-1.5 text-[13px] text-zinc-500 active:bg-zinc-100"
              >
                <span>{stewardProposal ? L('Trace', 'Trace') : L('定位', 'Locate')}</span>
                <ChevronRight size={14}/>
              </button>
            )}
          </div>

          <h3 className={`m-0 flex items-center gap-2 text-[17px] font-semibold tracking-[-0.01em] ${cardBusy ? 'mb-0 text-zinc-500' : 'mb-1.5 text-zinc-900'}`}>
            <span className="min-w-0 flex-1 break-words">{card.title}</span>
            {cardBusy ? (
              <span
                data-testid="mobile-inbox-card-submitting"
                className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-zinc-100 px-2.5 py-0.5 text-[12px] font-medium text-zinc-600"
              >
                {submitState === 'collapsing'
                  ? <Check size={12} strokeWidth={2.6} aria-hidden="true"/>
                  : <Spinner size={12} className="text-current" label={L('提交中', 'Submitting')}/>}
                <span>{submitState === 'collapsing' ? L('已提交', 'Sent') : L('提交中…', 'Submitting…')}</span>
              </span>
            ) : complete ? (
              <span
                aria-label={L('已填写', 'Ready')}
                className="grid h-[18px] w-[18px] shrink-0 place-items-center rounded-full bg-accent text-accent-fg"
              >
                <Check size={11} strokeWidth={3}/>
              </span>
            ) : null}
          </h3>

          {errorMessage && !cardBusy && (
            <div
              role="alert"
              data-testid="mobile-inbox-card-error"
              className="mb-2.5 flex items-start gap-1.5 rounded-xl border border-red-200 bg-red-50/80 px-3 py-2 text-[12.5px] leading-[1.45] text-red-700 dark:border-red-500/35 dark:bg-red-950/35 dark:text-red-300"
            >
              <AlertCircle size={14} className="mt-0.5 shrink-0"/>
              <span className="min-w-0 flex-1 break-words">{errorMessage}</span>
            </div>
          )}

          <div className="ui-inbox-card-body" data-folded={cardBusy ? 'true' : undefined}>
            <div>
              {confirm && (
                <div>
                  {confirm.summary && (
                    <p className="mb-2 text-[14.5px] leading-[1.5] text-zinc-500">{confirm.summary}</p>
                  )}
                  {stewardProposal ? (
                    <div className="mb-3">
                      <StewardProposalItemsList
                        proposal={stewardProposal}
                        selectedIds={selectedIds}
                        archiveLinkedSessions={archiveLinked}
                        touch
                        disabled={cardBusy}
                        onSelectedIdsChange={next => onDraft({ ...base, selectedWorkstreamIds: next })}
                        onArchiveLinkedChange={next => onDraft({ ...base, archiveLinkedSessions: next })}
                      />
                    </div>
                  ) : (
                    confirm.details.length > 0 && (
                      <div className="mb-2.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[13.5px]">
                        {confirm.details.map((item, idx) => (
                          <div key={idx} className="contents">
                            <span className="text-zinc-400">{item.label}</span>
                            <span className="truncate font-mono text-[13px] text-zinc-800">{item.value}</span>
                          </div>
                        ))}
                      </div>
                    )
                  )}
                  {confirm.command && (
                    <div className="mb-3 overflow-x-auto whitespace-nowrap rounded-xl bg-[rgb(var(--code-bg))] px-3 py-2 font-mono text-[13px] text-zinc-700">
                      $ {confirm.command}
                    </div>
                  )}
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={cardBusy}
                      data-testid={`mobile-inbox-cancel-${card.instanceId}`}
                      onClick={() => onDraft({ ...base, decision: base.decision === 'cancel' ? undefined : 'cancel' })}
                      className={`h-[46px] ${highRiskHold ? 'shrink-0 px-3.5' : 'flex-1'} rounded-xl text-[15px] font-medium transition-colors duration-75 disabled:opacity-45 ${
                        base.decision === 'cancel'
                          ? 'bg-accent text-accent-fg'
                          : 'border border-zinc-200 bg-transparent text-zinc-700 active:bg-zinc-100'
                      }`}
                    >
                      {confirm.cancelLabel}
                    </button>
                    {highRiskHold ? (
                      <button
                        type="button"
                        data-testid={`mobile-inbox-hold-confirm-${card.instanceId}`}
                        data-holding={holdConfirm.holding ? 'true' : undefined}
                        disabled={sending || cardBusy || emptyCloseSelection}
                        {...holdConfirm.handlers}
                        className="ui-phone-hold-btn relative flex h-[46px] flex-1 items-center justify-center overflow-hidden rounded-xl border border-red-300 bg-red-50/70 px-3 text-[14px] font-semibold text-red-700 disabled:opacity-45 dark:border-red-500/40 dark:bg-red-950/30 dark:text-red-300"
                      >
                        <span aria-hidden="true" className="ui-phone-hold-fill bg-red-600/20 dark:bg-red-500/30"/>
                        <span className="relative z-10 truncate">
                          {holdConfirm.keyboardArmed
                            ? L('再按一次 Enter/Space 确认', 'Press Enter/Space again')
                            : holdConfirm.holding
                              ? L('按住确认风险并完结…', 'Hold to close…')
                              : L(`按住 0.8 秒完结 (${selectedIds.length})`, `Hold 0.8s to close (${selectedIds.length})`)}
                        </span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        data-testid={`mobile-inbox-confirm-${card.instanceId}`}
                        disabled={cardBusy || emptyCloseSelection}
                        onClick={() => onDraft({ ...base, decision: base.decision === 'confirm' ? undefined : 'confirm' })}
                        className={`h-[46px] flex-1 rounded-xl text-[15px] font-medium transition-colors duration-75 disabled:opacity-45 ${
                          base.decision === 'confirm'
                            ? 'bg-accent text-accent-fg'
                            : 'border border-zinc-200 bg-transparent text-zinc-700 active:bg-zinc-100'
                        }`}
                      >
                        {isCloseProposal ? L(`确认完结 (${selectedIds.length})`, `Confirm close (${selectedIds.length})`) : confirm.confirmLabel}
                      </button>
                    )}
                  </div>
                </div>
              )}

              {ask && (
                <div className="space-y-3">
                  {ask.questions.map(question => {
                    const selected = base.answers[question.id] ?? [];
                    const otherText = base.other[question.id] ?? '';
                    return (
                      <div key={question.id}>
                        {ask.questions.length > 1 && (
                          <div className="mb-1 text-[14px] font-medium text-zinc-700">{question.prompt}</div>
                        )}
                        <div className="divide-y divide-zinc-200/70">
                          {question.options.map(opt => {
                            const isSel = selected.includes(opt.value);
                            return (
                              <button
                                key={opt.value}
                                type="button"
                                disabled={cardBusy}
                                role={question.multi ? 'checkbox' : 'radio'}
                                aria-checked={isSel}
                                onClick={() => onDraft(pickOption(card, base, question.id, opt.value))}
                                className="flex min-h-[50px] w-full items-center gap-3 py-1.5 text-left text-[15.5px] text-zinc-900 active:bg-zinc-100/70 disabled:opacity-50"
                              >
                                <span
                                  aria-hidden="true"
                                  className={`grid h-[22px] w-[22px] shrink-0 place-items-center border-[1.5px] transition-colors duration-75 ${
                                    question.multi ? 'rounded-md' : 'rounded-full'
                                  } ${isSel ? 'border-accent bg-accent text-accent-fg' : 'border-zinc-400 bg-transparent'}`}
                                >
                                  {isSel && (question.multi
                                    ? <Check size={13} strokeWidth={3}/>
                                    : <span className="h-2.5 w-2.5 rounded-full bg-accent-fg"/>)}
                                </span>
                                <span className="min-w-0 flex-1">
                                  <span className="block leading-[1.4]">{opt.label}</span>
                                  {opt.description && (
                                    <span className="block text-[12.5px] text-zinc-500">{opt.description}</span>
                                  )}
                                </span>
                                {opt.recommended && (
                                  <span className="shrink-0 text-[12px] text-zinc-400">{L('推荐', 'Rec')}</span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                        {question.allowOther && (
                          <input
                            data-mobile-keyboard-trigger=""
                            disabled={cardBusy}
                            value={otherText}
                            onChange={event => onDraft({
                              ...base,
                              other: { ...base.other, [question.id]: event.target.value }
                            })}
                            placeholder={resolveAskOtherPlaceholder({
                              customPlaceholder: question.otherPlaceholder,
                              isOtherOnly: question.options.length === 0 && question.allowOther,
                              isMobile: true,
                              locale
                            })}
                            aria-label={L('补充想法', 'Custom answer')}
                            className="mt-1 h-[46px] w-full border-0 border-b border-zinc-200 bg-transparent px-0.5 text-[16px] text-zinc-900 outline-none placeholder:text-zinc-400 focus:border-zinc-500 disabled:opacity-50"
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {decl && (
                canAnswerInline(card) ? (
                  <div className="mt-2 flex flex-wrap gap-2">
                    {decl.actions.map(action => {
                      const isSel = base.action === action.value;
                      return (
                        <button
                          key={action.value}
                          type="button"
                          disabled={cardBusy}
                          onClick={() => onDraft({ ...base, action: isSel ? undefined : action.value })}
                          className={`h-[44px] min-w-[100px] flex-1 rounded-xl px-3 text-[14.5px] font-medium disabled:opacity-45 ${
                            isSel
                              ? 'bg-accent text-accent-fg'
                              : 'border border-zinc-200 text-zinc-700 active:bg-zinc-100'
                          }`}
                        >
                          {action.label}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={cardBusy}
                    onClick={onLocate}
                    className="mt-2 inline-flex h-11 items-center gap-1 rounded-xl bg-zinc-100 px-3.5 text-[14px] font-medium text-zinc-800 disabled:opacity-45"
                  >
                    <span>{L('回到对话填写表单', 'Fill form in chat')}</span>
                    <ChevronRight size={15}/>
                  </button>
                )
              )}
            </div>
          </div>
        </article>
      </SwipeRow>
    </div>
  );
});
