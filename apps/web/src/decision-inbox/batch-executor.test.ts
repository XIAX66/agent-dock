import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
  BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
  STEWARD_PROPOSAL_PLUGIN_ID,
  type BatchInteractionResult,
  type DecisionInboxCard,
  type StewardActionProposal,
  type WorkstreamsSnapshot
} from '@agent-dock/agent-dock-shared';
import { I18nProvider } from '../i18n';
import { TooltipProvider } from '../HoverTooltip';
import { MobileDecisionsPage } from '../mobile/MobileDecisionsPage';
import { MobileToast } from '../mobile/MobileToast';
import {
  DecisionBatchSubmitError,
  executeDecisionBatch,
  formatDecisionBatchProgressLabel,
  formatPartialFailureToast,
  STEWARD_BATCH_CONCURRENCY,
  type DecisionBatchProgress
} from './batch-executor';
import { DecisionInboxCapsule, DecisionInboxPanel } from './DecisionInboxPanel';
import { cardKey, emptyDraft, type InboxDraft } from './inbox-model';
import type { DecisionInboxController } from './useDecisionInbox';

const dir = dirname(fileURLToPath(import.meta.url));
const CJK_RE = /[\u4e00-\u9fff]/;

const baseCard = {
  taskId: 'task_1',
  turnIndex: 1,
  distance: 0,
  staleAfter: 6,
  createdAt: '2026-12-22T00:00:00.000Z'
};

function makeAskCard(id: string, title = `Question ${id}`): DecisionInboxCard {
  return {
    ...baseCard,
    pluginId: BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
    instanceId: id,
    kind: 'ask',
    title,
    spec: {
      id,
      questions: [
        {
          id: 'q1',
          prompt: 'Pick one option',
          multi: false,
          allowOther: true,
          options: [
            { value: 'a', label: 'Option A' },
            { value: 'b', label: 'Option B' }
          ]
        }
      ]
    }
  };
}

function makeConfirmCard(id: string, title = `Confirm ${id}`): DecisionInboxCard {
  return {
    ...baseCard,
    pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
    instanceId: id,
    kind: 'confirm',
    title,
    risk: 'medium',
    spec: {
      id,
      title,
      summary: 'Confirm this operation',
      risk: 'medium',
      confirmLabel: 'Confirm',
      cancelLabel: 'Cancel',
      details: [],
      allowComment: true
    }
  };
}

function makeStewardCard(id: string, wsId = `ws_${id}`): DecisionInboxCard {
  const proposal: StewardActionProposal = {
    id,
    kind: 'close_workstreams',
    summary: `Close workstream ${wsId}`,
    workstreamIds: [wsId],
    risk: 'low',
    status: 'pending',
    createdAt: '2026-12-22T00:00:00.000Z',
    items: [
      {
        id: wsId,
        title: `Workstream ${wsId}`,
        status: 'open',
        ball: 'ready_to_close',
        stage: 'Ready',
        unmerged: false,
        activeTaskCount: 0,
        activeSessionCount: 0,
        archivableSessionIds: [],
        lastActivityAt: '2026-12-22T00:00:00.000Z',
        inactiveHours: 36,
        riskReasons: []
      }
    ]
  };
  return {
    ...baseCard,
    pluginId: STEWARD_PROPOSAL_PLUGIN_ID,
    instanceId: id,
    kind: 'confirm',
    source: 'steward',
    title: proposal.summary,
    risk: 'low',
    spec: {
      id,
      title: proposal.summary,
      summary: 'Review and apply steward proposal',
      risk: 'low',
      confirmLabel: 'Confirm close',
      cancelLabel: 'Dismiss',
      details: [],
      allowComment: true
    },
    stewardProposal: proposal
  };
}

function makeWorkstreamsSnapshot(proposals: StewardActionProposal[], appliedId?: string): WorkstreamsSnapshot {
  return {
    workstreams: [],
    steward: {
      enabled: true,
      autoTrack: true,
      includeRegularSessions: false,
      ancestorSessionIds: [],
      sessionState: 'idle',
      acp: false,
      generation: 1,
      model: 'mock',
      llm: false,
      rounds: 0,
      maxRounds: 20,
      contextPercent: 0,
      callsToday: 0,
      dailyBudget: 100,
      mode: 'hybrid',
      syncing: false,
      usage: {
        sessionInputTokens: 0,
        sessionOutputTokens: 0,
        sessionCacheReadTokens: 0,
        sessionTotalTokens: 0,
        todayTotalTokens: 0,
        todayTurns: 0,
        todayCostUsd: 0
      },
      availableAgents: []
    },
    prefs: [],
    logs: [],
    proposals,
    ...(appliedId ? {
      applied: {
        proposalId: appliedId,
        kind: 'close_workstreams',
        closedWorkstreamIds: [`ws_${appliedId}`],
        reopenedWorkstreamIds: [],
        skippedWorkstreamIds: [],
        archivedSessionIds: [],
        auditLogId: `log_${appliedId}`
      }
    } : {})
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Decision Inbox batch executor — concurrency, progress & precision rollback', () => {
  it('runs session batchInteract in parallel with bounded-concurrency steward pool and emits incremental progress', async () => {
    const ask1 = makeAskCard('ask_1');
    const confirm1 = makeConfirmCard('cfm_1');
    const stewardCards = ['sp_1', 'sp_2', 'sp_3', 'sp_4', 'sp_5'].map(id => makeStewardCard(id));
    const allCards = [ask1, confirm1, ...stewardCards];

    const drafts: Record<string, InboxDraft> = {
      [cardKey(ask1)]: { ...emptyDraft(), answers: { q1: ['a'] } },
      [cardKey(confirm1)]: { ...emptyDraft(), decision: 'confirm' },
      [cardKey(stewardCards[0]!)]: { ...emptyDraft(), decision: 'confirm' },
      [cardKey(stewardCards[1]!)]: { ...emptyDraft(), decision: 'confirm' },
      [cardKey(stewardCards[2]!)]: { ...emptyDraft(), decision: 'cancel', comment: 'keep open' },
      [cardKey(stewardCards[3]!)]: { ...emptyDraft(), decision: 'confirm' },
      [cardKey(stewardCards[4]!)]: { ...emptyDraft(), decision: 'confirm' }
    };

    let inFlightSteward = 0;
    let peakInFlightSteward = 0;
    let sessionBatchStartedWhileStewardActive = false;
    const stewardGates = new Map(stewardCards.map(c => [c.instanceId, deferred<WorkstreamsSnapshot>()]));
    const sessionGate = deferred<BatchInteractionResult>();
    const progressEvents: string[][] = [];

    const runPromise = executeDecisionBatch({
      cards: allCards,
      drafts,
      note: 'Ship it',
      isGlobal: false,
      effectiveSessionId: 'ses_main',
      concurrency: STEWARD_BATCH_CONCURRENCY,
      applySteward: async id => {
        inFlightSteward += 1;
        peakInFlightSteward = Math.max(peakInFlightSteward, inFlightSteward);
        try {
          return await stewardGates.get(id)!.promise;
        } finally {
          inFlightSteward -= 1;
        }
      },
      dismissSteward: async id => {
        inFlightSteward += 1;
        peakInFlightSteward = Math.max(peakInFlightSteward, inFlightSteward);
        try {
          return await stewardGates.get(id)!.promise;
        } finally {
          inFlightSteward -= 1;
        }
      },
      batchInteract: async (_sid, body) => {
        if (inFlightSteward > 0) sessionBatchStartedWhileStewardActive = true;
        expect(body.items).toHaveLength(2);
        expect(body.note).toBe('Ship it');
        return sessionGate.promise;
      },
      onGroupSucceeded: cards => {
        progressEvents.push(cards.map(c => c.instanceId));
      }
    });

    await Promise.resolve();
    expect(peakInFlightSteward).toBe(STEWARD_BATCH_CONCURRENCY);
    expect(sessionBatchStartedWhileStewardActive).toBe(true);

    // Session batch completes first -> incremental progress immediately advances by 2.
    sessionGate.resolve({
      batchId: 'batch_1',
      submitted: [
        { pluginId: BUILTIN_ASK_USER_QUESTION_PLUGIN_ID, instanceId: 'ask_1', title: ask1.title, summary: 'Option A' },
        { pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID, instanceId: 'cfm_1', title: confirm1.title, summary: 'Confirmed' }
      ],
      alreadySubmitted: []
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(progressEvents[0]).toEqual(['ask_1', 'cfm_1']);

    // Release steward proposals one by one; pool fills remaining slots up to concurrency 3.
    const allProposals = stewardCards.map(c => ({ ...c.stewardProposal! }));
    for (const card of stewardCards) {
      const target = allProposals.find(p => p.id === card.instanceId)!;
      target.status = card.instanceId === 'sp_3' ? 'dismissed' : 'applied';
      stewardGates.get(card.instanceId)!.resolve(
        makeWorkstreamsSnapshot(allProposals.map(p => ({ ...p })), card.instanceId === 'sp_3' ? undefined : card.instanceId)
      );
      await Promise.resolve();
      await Promise.resolve();
    }

    const result = await runPromise;
    expect(peakInFlightSteward).toBe(3);
    expect(result.failed).toEqual([]);
    expect(result.succeededCards).toHaveLength(7);
    expect(result.stewardApplied).toHaveLength(4);
    expect(result.stewardDismissed).toEqual(['sp_3']);
    expect(progressEvents).toHaveLength(6); // 1 session batch group + 5 steward cards
    expect(result.workstreamsNeedsBackgroundSync).toBeUndefined();
  });

  it('isolates partial failures so succeeded cards still commit and failed cards report exact errors', async () => {
    const ask1 = makeAskCard('ask_ok');
    const spOk = makeStewardCard('sp_ok');
    const spFail = makeStewardCard('sp_fail');
    const drafts: Record<string, InboxDraft> = {
      [cardKey(ask1)]: { ...emptyDraft(), answers: { q1: ['a'] } },
      [cardKey(spOk)]: { ...emptyDraft(), decision: 'confirm' },
      [cardKey(spFail)]: { ...emptyDraft(), decision: 'confirm' }
    };

    const succeeded: string[] = [];
    const failed: Array<{ ids: string[]; error: string }> = [];

    const result = await executeDecisionBatch({
      cards: [ask1, spOk, spFail],
      drafts,
      isGlobal: false,
      effectiveSessionId: 'ses_main',
      applySteward: async id => {
        if (id === 'sp_fail') throw new Error('Workstream locked by concurrent sync');
        return makeWorkstreamsSnapshot([{ ...spOk.stewardProposal!, status: 'applied' }], id);
      },
      dismissSteward: async () => makeWorkstreamsSnapshot([]),
      batchInteract: async () => ({
        batchId: 'batch_ok',
        submitted: [{ pluginId: BUILTIN_ASK_USER_QUESTION_PLUGIN_ID, instanceId: 'ask_ok', summary: 'Option A' }],
        alreadySubmitted: []
      }),
      onGroupSucceeded: cards => succeeded.push(...cards.map(c => c.instanceId)),
      onGroupFailed: (cards, err) => failed.push({ ids: cards.map(c => c.instanceId), error: err })
    });

    expect(succeeded.sort()).toEqual(['ask_ok', 'sp_ok']);
    expect(failed).toEqual([{ ids: ['sp_fail'], error: 'Workstream locked by concurrent sync' }]);
    expect(result.succeededCards.map(c => c.instanceId).sort()).toEqual(['ask_ok', 'sp_ok']);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]!.card.instanceId).toBe('sp_fail');
    expect(result.failed[0]!.error).toBe('Workstream locked by concurrent sync');
  });

  it('throws DecisionBatchSubmitError when every card in the batch fails', async () => {
    const sp1 = makeStewardCard('sp_1');
    const ask1 = makeAskCard('ask_1');
    const drafts: Record<string, InboxDraft> = {
      [cardKey(sp1)]: { ...emptyDraft(), decision: 'confirm' },
      [cardKey(ask1)]: { ...emptyDraft(), answers: { q1: ['a'] } }
    };

    await expect(executeDecisionBatch({
      cards: [sp1, ask1],
      drafts,
      isGlobal: false,
      effectiveSessionId: 'ses_main',
      applySteward: async () => { throw new Error('Steward unavailable'); },
      dismissSteward: async () => { throw new Error('Steward unavailable'); },
      batchInteract: async () => { throw new Error('Session archived'); }
    })).rejects.toBeInstanceOf(DecisionBatchSubmitError);
  });

  it('reconciles out-of-order concurrent WorkstreamsSnapshots without reverting resolved proposals to pending', async () => {
    const sp1 = makeStewardCard('sp_1');
    const sp2 = makeStewardCard('sp_2');
    const drafts: Record<string, InboxDraft> = {
      [cardKey(sp1)]: { ...emptyDraft(), decision: 'confirm' },
      [cardKey(sp2)]: { ...emptyDraft(), decision: 'cancel' }
    };
    const gate1 = deferred<WorkstreamsSnapshot>();
    const gate2 = deferred<WorkstreamsSnapshot>();

    const runPromise = executeDecisionBatch({
      cards: [sp1, sp2],
      drafts,
      isGlobal: true,
      effectiveSessionId: '__global__',
      applySteward: () => gate1.promise,
      dismissSteward: () => gate2.promise,
      batchInteract: vi.fn()
    });

    // sp2 resolves first with BOTH proposals updated; sp1 arrives later with a stale snapshot where sp2 is still pending.
    gate2.resolve(makeWorkstreamsSnapshot([
      { ...sp1.stewardProposal!, status: 'applied' },
      { ...sp2.stewardProposal!, status: 'dismissed' }
    ]));
    await Promise.resolve();
    gate1.resolve(makeWorkstreamsSnapshot([
      { ...sp1.stewardProposal!, status: 'applied' },
      { ...sp2.stewardProposal!, status: 'pending' }
    ], 'sp_1'));

    const result = await runPromise;
    expect(result.latestWorkstreams?.proposals.every(p => p.status !== 'pending')).toBe(true);
    expect(result.workstreamsNeedsBackgroundSync).toBeUndefined();

    // When every returned snapshot still has a cross-in-flight pending proposal, patches status and flags background sync.
    const resultStale = await executeDecisionBatch({
      cards: [sp1, sp2],
      drafts,
      isGlobal: true,
      effectiveSessionId: '__global__',
      applySteward: async () => makeWorkstreamsSnapshot([
        { ...sp1.stewardProposal!, status: 'applied' },
        { ...sp2.stewardProposal!, status: 'pending' }
      ], 'sp_1'),
      dismissSteward: async () => makeWorkstreamsSnapshot([
        { ...sp1.stewardProposal!, status: 'pending' },
        { ...sp2.stewardProposal!, status: 'dismissed' }
      ]),
      batchInteract: vi.fn()
    });
    expect(resultStale.latestWorkstreams?.proposals.map(p => [p.id, p.status])).toEqual([
      ['sp_1', 'applied'],
      ['sp_2', 'dismissed']
    ]);
    expect(resultStale.workstreamsNeedsBackgroundSync).toBe(true);
  });

  it('formats bilingual progress labels and partial failure toasts without CJK leaks in en-US', () => {
    const zh = (z: string, _e: string) => z;
    const en = (_z: string, e: string) => e;

    expect(formatDecisionBatchProgressLabel({ total: 6, completed: 2 }, zh)).toBe('发送中 2/6');
    expect(formatDecisionBatchProgressLabel({ total: 6, completed: 2 }, en)).toBe('Sending 2/6');
    expect(formatDecisionBatchProgressLabel({ total: 1, completed: 0 }, zh)).toBe('发送中…');
    expect(formatDecisionBatchProgressLabel({ total: 1, completed: 0 }, en)).toBe('Sending…');
    expect(formatDecisionBatchProgressLabel(null, en)).toBe('Sending…');

    const failCard = makeStewardCard('sp_err');
    const zhToast = formatPartialFailureToast(4, [{ card: failCard, error: '网络超时' }], zh);
    const enToast = formatPartialFailureToast(4, [{ card: failCard, error: 'Network timeout' }], en);
    expect(zhToast).toBe('已处理 4 项，1 项失败（已保留草稿）：网络超时');
    expect(enToast).toBe('Processed 4, 1 failed (drafts kept): Network timeout');
    expect(CJK_RE.test(enToast)).toBe(false);
  });
});

describe('Decision Inbox UI — submitting / collapsing / failure rollback states (Desktop & Mobile, zh-CN & en-US)', () => {
  const cardSubmitting = makeAskCard('ask_sub', 'Choose runtime');
  const cardCollapsing = makeConfirmCard('cfm_col', 'Deploy beta');
  const cardFailed = makeStewardCard('sp_fail', 'ws_99');

  const progress: DecisionBatchProgress = {
    total: 5,
    completed: 2,
    failed: 1,
    submittingKeys: new Set([cardKey(cardSubmitting)]),
    collapsingKeys: new Set([cardKey(cardCollapsing)])
  };

  const inboxStub = {
    active: [cardSubmitting, cardCollapsing, cardFailed],
    stale: [],
    drafts: {
      [cardKey(cardSubmitting)]: { ...emptyDraft(), answers: { q1: ['a'] } },
      [cardKey(cardCollapsing)]: { ...emptyDraft(), decision: 'confirm' },
      [cardKey(cardFailed)]: { ...emptyDraft(), decision: 'confirm' }
    },
    ready: [cardFailed],
    snapshot: { active: [cardSubmitting, cardCollapsing, cardFailed], possiblyStale: [], invalidated: [], staleAfterTurns: 6 },
    query: { isFetching: false },
    batch: { isPending: true },
    batchProgress: progress,
    failedCardErrors: { [cardKey(cardFailed)]: 'Proposal conflict: retry required' },
    clearCardError: () => undefined,
    setDraft: () => undefined,
    refresh: () => undefined
  } as unknown as DecisionInboxController;

  it('renders desktop panel & capsule with spinner, live progress, folded submitting card, collapsing card, and inline error', () => {
    const zhPanel = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(DecisionInboxPanel, {
        mode: 'docked',
        inbox: inboxStub,
        onFocusKeyChange: () => undefined,
        onClose: () => undefined,
        onLocate: () => undefined,
        onSkip: () => undefined,
        onSkipAll: () => undefined,
        onSendOne: () => undefined,
        onSendBatch: () => undefined
      }))
    );
    expect(zhPanel).toContain('data-testid="decision-inbox-progress"');
    expect(zhPanel).toContain('正在提交 2 / 5 项');
    expect(zhPanel).toContain('发送中 2/5');
    expect(zhPanel).toContain('animate-spin');
    expect(zhPanel).toContain('data-submit-state="submitting"');
    expect(zhPanel).toContain('data-folded="true"');
    expect(zhPanel).toContain('提交中…');
    expect(zhPanel).toContain('data-collapsing="true"');
    expect(zhPanel).toContain('已提交');
    expect(zhPanel).toContain('data-testid="decision-inbox-card-error"');
    expect(zhPanel).toContain('Proposal conflict: retry required');

    const enPanel = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en-US' }, createElement(TooltipProvider, null, createElement(DecisionInboxPanel, {
        mode: 'docked',
        inbox: inboxStub,
        onFocusKeyChange: () => undefined,
        onClose: () => undefined,
        onLocate: () => undefined,
        onSkip: () => undefined,
        onSkipAll: () => undefined,
        onSendOne: () => undefined,
        onSendBatch: () => undefined
      })))
    );
    expect(enPanel).toContain('Submitting 2 / 5');
    expect(enPanel).toContain('Sending 2/5');
    expect(enPanel).toContain('Submitting…');
    expect(enPanel).toContain('Sent');
    expect(CJK_RE.test(enPanel)).toBe(false);

    const enCapsule = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en-US' }, createElement(TooltipProvider, null, createElement(DecisionInboxCapsule, {
        activeCount: 3,
        readyCount: 0,
        sending: true,
        batchProgress: progress,
        onOpen: () => undefined,
        onSend: () => undefined
      })))
    );
    expect(enCapsule).toContain('data-testid="decision-inbox-capsule-send"');
    expect(enCapsule).toContain('aria-busy="true"');
    expect(enCapsule).toContain('Sending 2/5');
    expect(enCapsule).toContain('animate-spin');
    expect(CJK_RE.test(enCapsule)).toBe(false);
  });

  it('renders mobile decisions page and error toast cleanly across zh-CN and en-US', () => {
    const zhMobile = renderToStaticMarkup(
      createElement(MobileDecisionsPage, {
        sessionId: 'ses_main',
        inbox: inboxStub,
        recentAnswered: [],
        onGoChat: () => undefined,
        onLocateCard: () => undefined,
        onSkipCard: () => undefined,
        onSkipAllCards: () => undefined,
        onSendBatch: () => undefined,
        onDirectApplySteward: () => undefined
      })
    );
    expect(zhMobile).toContain('data-testid="mobile-inbox-progress"');
    expect(zhMobile).toContain('提交中 2 / 5');
    expect(zhMobile).toContain('发送中 2/5');
    expect(zhMobile).toContain('data-testid="mobile-inbox-card-submitting"');
    expect(zhMobile).toContain('data-testid="mobile-inbox-card-error"');
    expect(zhMobile).toContain('data-collapsing="true"');
    expect(zhMobile).toContain('data-folded="true"');

    const enMobile = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en-US' }, createElement(MobileDecisionsPage, {
        sessionId: 'ses_main',
        inbox: inboxStub,
        recentAnswered: [],
        onGoChat: () => undefined,
        onLocateCard: () => undefined,
        onSkipCard: () => undefined,
        onSkipAllCards: () => undefined,
        onSendBatch: () => undefined,
        onDirectApplySteward: () => undefined
      }))
    );
    expect(enMobile).toContain('Sending 2/5');
    expect(enMobile).toContain('Submitting…');
    expect(enMobile).toContain('Sent');
    expect(CJK_RE.test(enMobile)).toBe(false);

    const errToast = renderToStaticMarkup(
      createElement(MobileToast, {
        toast: { id: 1, text: 'Processed 4, 1 failed (drafts kept)', tone: 'error' },
        onDismiss: () => undefined
      })
    );
    expect(errToast).toContain('role="alert"');
    expect(errToast).toContain('aria-live="assertive"');
    expect(errToast).toContain('data-tone="error"');
    expect(errToast).toContain('ui-hub-toast-error');
  });

  it('static guardrails: reduced-motion CSS, sync double-submit lock, targeted invalidation, and caller wiring', () => {
    const css = readFileSync(resolve(dir, '../copilot-hub/copilot-hub.css'), 'utf8');
    expect(css).toContain('.ui-inbox-card-shell[data-collapsing="true"]');
    expect(css).toContain('.ui-inbox-card-body[data-folded="true"]');
    expect(css).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.ui-inbox-card-shell,\s*\.ui-inbox-card-body\s*\{\s*transition:\s*none;/);

    const hookSrc = readFileSync(resolve(dir, './useDecisionInbox.ts'), 'utf8');
    expect(hookSrc).toContain('batchLockRef');
    expect(hookSrc).toContain('prefers-reduced-motion: reduce');
    expect(hookSrc).toContain("qc.cancelQueries({ queryKey: ['decision-inbox'] })");
    expect(hookSrc).toContain('syncAfterBatch');

    const sessionPaneSrc = readFileSync(resolve(dir, '../SessionPane.tsx'), 'utf8');
    expect(sessionPaneSrc).toContain('formatPartialFailureToast');
    expect(sessionPaneSrc).toContain('batchProgress={decisionInbox.batchProgress}');
    expect(sessionPaneSrc).toContain('onAllSucceeded');

    const phoneShellSrc = readFileSync(resolve(dir, '../mobile/PhoneShell.tsx'), 'utf8');
    expect(phoneShellSrc).toContain('formatPartialFailureToast');
    expect(phoneShellSrc).toContain("tone: 'error'");
    expect(phoneShellSrc).toContain('onAllSucceeded');
  });
});
