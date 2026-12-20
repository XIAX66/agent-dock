import { useCallback, useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  GLOBAL_DECISION_INBOX_SESSION_ID,
  isStewardProposalCard,
  type BatchInteractionResult,
  type DecisionInboxCard,
  type DecisionInboxSnapshot,
  type StewardApplyProposalOutcome,
  type WorkstreamsSnapshot
} from '@agent-dock/agent-dock-shared';
import { api } from '../api';
import { workstreamsQueryKey } from '../copilot-hub/useWorkstreams';
import {
  cardKey,
  isDraftComplete,
  loadInboxDrafts,
  saveInboxDrafts,
  selectedProposalWorkstreamIds,
  stewardProposalOf,
  toBatchItem,
  type InboxDraft
} from './inbox-model';

export const decisionInboxQueryKey = (sessionId: string) => ['decision-inbox', sessionId || GLOBAL_DECISION_INBOX_SESSION_ID] as const;

export interface DecisionBatchSubmitResult extends BatchInteractionResult {
  stewardApplied: StewardApplyProposalOutcome[];
  stewardDismissed: string[];
}

/**
 * 决策收件箱数据层：快照轮询 + 本地草稿 + 单张快答 / 聚合作答 / 跳过 + 管家提案原生双向同步。
 * 会话状态一变（每轮结束）或管家快照更新时就重拉，保证胶囊计数与三端状态实时准确。
 */
export function useDecisionInbox(sessionId: string, options: {
  enabled: boolean;
  sessionState?: string;
  /** 任意变化即重拉快照（如时间线里的作答 / 跳过记录签名）。 */
  refreshKey?: string | number;
  /** 时间线已作答（含乐观态）的卡片键：立即从收件箱隐藏，不等服务端快照。 */
  answeredKeys?: ReadonlySet<string>;
}) {
  const qc = useQueryClient();
  const effectiveSessionId = sessionId.trim() || GLOBAL_DECISION_INBOX_SESSION_ID;
  const isGlobal = effectiveSessionId === GLOBAL_DECISION_INBOX_SESSION_ID;
  const query = useQuery({
    queryKey: decisionInboxQueryKey(effectiveSessionId),
    queryFn: () => (isGlobal ? api.globalDecisionInbox() : api.decisionInbox(effectiveSessionId)),
    enabled: options.enabled,
    staleTime: 4_000,
    refetchInterval: options.enabled ? 15_000 : false,
    refetchOnWindowFocus: true
  });
  useEffect(() => {
    if (!options.enabled) return;
    void qc.invalidateQueries({ queryKey: decisionInboxQueryKey(effectiveSessionId) });
  }, [options.enabled, options.sessionState, options.refreshKey, qc, effectiveSessionId]);

  const [drafts, setDrafts] = useState<Record<string, InboxDraft>>(() => loadInboxDrafts(effectiveSessionId));
  useEffect(() => { setDrafts(loadInboxDrafts(effectiveSessionId)); }, [effectiveSessionId]);
  useEffect(() => { saveInboxDrafts(effectiveSessionId, drafts); }, [drafts, effectiveSessionId]);

  const snapshot: DecisionInboxSnapshot | undefined = query.data;
  const answeredKeys = options.answeredKeys;
  const active = useMemo(
    () => (snapshot?.active ?? []).filter(card => !answeredKeys?.has(cardKey(card))),
    [snapshot, answeredKeys]
  );
  const stale = useMemo(
    () => (snapshot?.possiblyStale ?? []).filter(card => !answeredKeys?.has(cardKey(card))),
    [snapshot, answeredKeys]
  );

  // 卡片已答 / 失效后自动清理残留草稿。
  useEffect(() => {
    if (!snapshot) return;
    const live = new Set([...snapshot.active, ...snapshot.possiblyStale].map(cardKey));
    setDrafts(current => {
      const keys = Object.keys(current).filter(key => live.has(key));
      return keys.length === Object.keys(current).length ? current : Object.fromEntries(keys.map(key => [key, current[key]!]));
    });
  }, [snapshot]);

  const setDraft = useCallback((card: DecisionInboxCard, next: InboxDraft) => {
    setDrafts(current => ({ ...current, [cardKey(card)]: next }));
  }, []);

  const ready = useMemo(
    () => [...active, ...stale].filter(card => isDraftComplete(card, drafts[cardKey(card)])),
    [active, stale, drafts]
  );

  const refresh = useCallback(() => {
    void qc.invalidateQueries({ queryKey: ['decision-inbox'] });
    void qc.invalidateQueries({ queryKey: workstreamsQueryKey });
    if (!isGlobal) {
      // 询问卡的「跳过 / 撤销」走原生交互记录：必须同步刷新会话交互映射，原对话卡片与收件箱才会一起回到待答态。
      void qc.invalidateQueries({ queryKey: ['session-output-plugin-interactions', effectiveSessionId] });
      void qc.invalidateQueries({ queryKey: ['tasks', effectiveSessionId] });
    }
  }, [qc, effectiveSessionId, isGlobal]);

  const dropDrafts = useCallback((cards: DecisionInboxCard[]) => {
    const keys = new Set(cards.map(cardKey));
    setDrafts(current => Object.fromEntries(Object.entries(current).filter(([key]) => !keys.has(key))));
  }, []);

  /** 乐观移除：提交后先从快照里拿掉，避免胶囊闪回旧计数。 */
  const optimisticRemove = useCallback((cards: DecisionInboxCard[]) => {
    const keys = new Set(cards.map(cardKey));
    qc.setQueryData<DecisionInboxSnapshot>(decisionInboxQueryKey(effectiveSessionId), current => current ? {
      ...current,
      active: current.active.filter(card => !keys.has(cardKey(card))),
      possiblyStale: current.possiblyStale.filter(card => !keys.has(cardKey(card)))
    } : current);
  }, [qc, effectiveSessionId]);

  const syncWorkstreamsCache = useCallback((latest: WorkstreamsSnapshot | undefined) => {
    if (!latest) return;
    qc.setQueryData(workstreamsQueryKey, latest);
    void qc.invalidateQueries({ queryKey: ['sessions'] });
    if (latest.steward.sessionId) {
      void qc.invalidateQueries({ queryKey: ['events', latest.steward.sessionId] });
      void qc.invalidateQueries({ queryKey: ['tasks', latest.steward.sessionId] });
      void qc.invalidateQueries({ queryKey: ['session-usage', latest.steward.sessionId] });
    }
  }, [qc]);

  const batch = useMutation({
    mutationFn: async ({ cards, note }: { cards: DecisionInboxCard[]; note?: string }): Promise<DecisionBatchSubmitResult> => {
      const stewardCards = cards.filter(isStewardProposalCard);
      const sessionCards = cards.filter(card => !isStewardProposalCard(card));

      const submitted: BatchInteractionResult['submitted'] = [];
      const alreadySubmitted: BatchInteractionResult['alreadySubmitted'] = [];
      const stewardApplied: StewardApplyProposalOutcome[] = [];
      const stewardDismissed: string[] = [];
      let latestWorkstreams: WorkstreamsSnapshot | undefined;

      for (const card of stewardCards) {
        const draft = drafts[cardKey(card)];
        const proposal = stewardProposalOf(card);
        const comment = draft?.comment?.trim() || note?.trim() || undefined;
        if (draft?.decision === 'confirm') {
          const workstreamIds = proposal && proposal.kind === 'close_workstreams'
            ? selectedProposalWorkstreamIds(proposal, draft.selectedWorkstreamIds)
            : undefined;
          const archiveLinkedSessions = draft.archiveLinkedSessions ?? proposal?.archiveLinkedSessions ?? false;
          const snap = await api.stewardApplyProposal(card.instanceId, {
            // 用户已在确认卡中显式选择确认放行风险
            force: true,
            ...(workstreamIds ? { workstreamIds } : {}),
            ...(archiveLinkedSessions ? { archiveLinkedSessions: true } : {}),
            ...(comment ? { comment } : {})
          });
          latestWorkstreams = snap;
          if (snap.applied) stewardApplied.push(snap.applied);
          submitted.push({
            pluginId: card.pluginId,
            instanceId: card.instanceId,
            title: card.title,
            summary: snap.applied?.closedWorkstreamIds.length
              ? `已完结 ${snap.applied.closedWorkstreamIds.length} 项`
              : '已确认执行'
          });
        } else {
          latestWorkstreams = await api.stewardDismissProposal(card.instanceId, comment);
          stewardDismissed.push(card.instanceId);
          submitted.push({
            pluginId: card.pluginId,
            instanceId: card.instanceId,
            title: card.title,
            summary: '已暂不执行'
          });
        }
      }
      syncWorkstreamsCache(latestWorkstreams);

      let batchId = `steward_${Date.now()}`;
      let task: unknown;
      if (sessionCards.length > 0 && !isGlobal) {
        const sessionResult = await api.batchInteract(effectiveSessionId, {
          items: sessionCards.map(card => toBatchItem(card, drafts[cardKey(card)]!)),
          ...(note?.trim() ? { note: note.trim() } : {})
        });
        batchId = sessionResult.batchId;
        task = sessionResult.task;
        submitted.push(...sessionResult.submitted);
        alreadySubmitted.push(...sessionResult.alreadySubmitted);
      }

      return { batchId, submitted, alreadySubmitted, ...(task ? { task } : {}), stewardApplied, stewardDismissed };
    },
    onSuccess: (_result, variables) => {
      optimisticRemove(variables.cards);
      dropDrafts(variables.cards);
      refresh();
    }
  });

  const dismiss = useMutation({
    mutationFn: (card: DecisionInboxCard) => api.dismissDecisionCard(effectiveSessionId, card.pluginId, card.instanceId, card.title),
    onMutate: card => { optimisticRemove([card]); dropDrafts([card]); },
    onSettled: () => refresh()
  });

  const restore = useMutation({
    mutationFn: (card: DecisionInboxCard) => api.restoreDecisionCard(effectiveSessionId, card.pluginId, card.instanceId),
    onSettled: () => refresh()
  });

  return {
    query,
    snapshot,
    active,
    stale,
    drafts,
    setDraft,
    ready,
    batch,
    dismiss,
    restore,
    refresh
  };
}

export type DecisionInboxController = ReturnType<typeof useDecisionInbox>;
