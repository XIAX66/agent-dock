import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  GLOBAL_DECISION_INBOX_SESSION_ID,
  isStewardProposalCard,
  type DecisionInboxCard,
  type DecisionInboxSnapshot
} from '@agent-dock/agent-dock-shared';
import { api } from '../api';
import { workstreamsQueryKey } from '../copilot-hub/useWorkstreams';
import {
  executeDecisionBatch,
  STEWARD_BATCH_CONCURRENCY,
  type DecisionBatchFailedItem,
  type DecisionBatchProgress,
  type DecisionBatchSubmitResult
} from './batch-executor';
import {
  cardKey,
  isDraftComplete,
  loadInboxDrafts,
  saveInboxDrafts,
  type InboxDraft
} from './inbox-model';

export {
  DecisionBatchSubmitError,
  formatDecisionBatchProgressLabel,
  formatPartialFailureToast,
  STEWARD_BATCH_CONCURRENCY,
  type DecisionBatchFailedItem,
  type DecisionBatchProgress,
  type DecisionBatchSubmitResult
} from './batch-executor';

export const decisionInboxQueryKey = (sessionId: string) => ['decision-inbox', sessionId || GLOBAL_DECISION_INBOX_SESSION_ID] as const;

const COLLAPSE_DURATION_MS = 180;

function shouldSkipCollapseMotion(): boolean {
  if (typeof window === 'undefined') return true;
  return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}

/**
 * 决策收件箱数据层：快照轮询 + 本地草稿 + 单张快答 / 并发聚合作答（含乐观折叠、实时进度与失败精准回滚）+ 跳过 + 管家提案双向同步。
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

  const batchLockRef = useRef(false);
  const lastBatchSyncAtRef = useRef(0);
  const activeSessionIdRef = useRef(effectiveSessionId);
  activeSessionIdRef.current = effectiveSessionId;
  const collapseTimersRef = useRef<Set<{ timer: ReturnType<typeof setTimeout>; resolve: () => void }>>(new Set());
  const prevRefreshTriggerRef = useRef<{ sessionId: string; sessionState?: string; refreshKey?: string | number } | null>(null);

  const [batchProgress, setBatchProgress] = useState<DecisionBatchProgress | null>(null);
  const [failedCardErrors, setFailedCardErrors] = useState<Record<string, string>>({});
  const [optimisticallyClearedKeys, setOptimisticallyClearedKeys] = useState<ReadonlySet<string>>(() => new Set());

  const batchProgressRef = useRef<DecisionBatchProgress | null>(null);
  batchProgressRef.current = batchProgress;

  useEffect(() => {
    if (!options.enabled) return;
    const prev = prevRefreshTriggerRef.current;
    prevRefreshTriggerRef.current = {
      sessionId: effectiveSessionId,
      sessionState: options.sessionState,
      refreshKey: options.refreshKey
    };
    // 首次挂载与切会话由 useQuery 自身触发拉取；批量提交进行中或刚同步完由本批作答引发的 refreshKey 变动时避免重复级联重拉。
    if (!prev || prev.sessionId !== effectiveSessionId) return;
    if (batchLockRef.current) return;
    if (Date.now() - lastBatchSyncAtRef.current < 1_500 && prev.sessionState === options.sessionState) return;
    void qc.invalidateQueries({ queryKey: decisionInboxQueryKey(effectiveSessionId) });
  }, [options.enabled, options.sessionState, options.refreshKey, qc, effectiveSessionId]);

  const [drafts, setDrafts] = useState<Record<string, InboxDraft>>(() => loadInboxDrafts(effectiveSessionId));
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;

  useEffect(() => {
    setDrafts(loadInboxDrafts(effectiveSessionId));
    setFailedCardErrors({});
    setOptimisticallyClearedKeys(new Set());
  }, [effectiveSessionId]);

  useEffect(() => {
    saveInboxDrafts(effectiveSessionId, drafts);
  }, [drafts, effectiveSessionId]);

  useEffect(() => () => {
    for (const entry of collapseTimersRef.current) {
      clearTimeout(entry.timer);
      entry.resolve();
    }
    collapseTimersRef.current.clear();
  }, []);

  const snapshot: DecisionInboxSnapshot | undefined = query.data;
  const answeredKeys = options.answeredKeys;
  const isHiddenKey = useCallback(
    (key: string) => {
      if (batchProgress?.collapsingKeys.has(key)) return false;
      return Boolean(answeredKeys?.has(key) || optimisticallyClearedKeys.has(key));
    },
    [answeredKeys, optimisticallyClearedKeys, batchProgress]
  );

  const active = useMemo(
    () => (snapshot?.active ?? []).filter(card => !isHiddenKey(cardKey(card))),
    [snapshot, isHiddenKey]
  );
  const stale = useMemo(
    () => (snapshot?.possiblyStale ?? []).filter(card => !isHiddenKey(cardKey(card))),
    [snapshot, isHiddenKey]
  );

  // 卡片已答 / 失效后自动清理残留草稿；正在提交中的卡片草稿必须保护，绝不误清。
  useEffect(() => {
    if (!snapshot) return;
    const live = new Set([...snapshot.active, ...snapshot.possiblyStale].map(cardKey));
    const protectedKeys = batchProgressRef.current?.submittingKeys;
    setDrafts(current => {
      const keys = Object.keys(current).filter(key => live.has(key) || Boolean(protectedKeys?.has(key)));
      return keys.length === Object.keys(current).length ? current : Object.fromEntries(keys.map(key => [key, current[key]!]));
    });
  }, [snapshot]);

  const clearCardError = useCallback((key: string) => {
    setFailedCardErrors(current => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }, []);

  const setDraft = useCallback((card: DecisionInboxCard, next: InboxDraft) => {
    const key = cardKey(card);
    setDrafts(current => ({ ...current, [key]: next }));
    setFailedCardErrors(current => {
      if (!(key in current)) return current;
      const updated = { ...current };
      delete updated[key];
      return updated;
    });
  }, []);

  const ready = useMemo(
    () => [...active, ...stale].filter(card => {
      const key = cardKey(card);
      if (batchProgress?.submittingKeys.has(key) || batchProgress?.collapsingKeys.has(key)) return false;
      return isDraftComplete(card, drafts[key]);
    }),
    [active, stale, drafts, batchProgress]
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
    setDrafts(current => {
      const remaining = Object.entries(current).filter(([key]) => !keys.has(key));
      return remaining.length === Object.keys(current).length ? current : Object.fromEntries(remaining);
    });
  }, []);

  /** 乐观移除：同步从所有 decision-inbox 查询缓存拿掉已完成卡片，避免胶囊与多视图闪回旧计数。 */
  const optimisticRemove = useCallback((cards: DecisionInboxCard[]) => {
    const keys = new Set(cards.map(cardKey));
    qc.setQueriesData<DecisionInboxSnapshot>({ queryKey: ['decision-inbox'] }, current => current ? {
      ...current,
      active: current.active.filter(card => !keys.has(cardKey(card))),
      possiblyStale: current.possiblyStale.filter(card => !keys.has(cardKey(card)))
    } : current);
  }, [qc]);

  /**
   * 整批结束后的精准合并刷新：
   * - 已被 `setQueryData` 写回最新快照的 `workstreams` 不重复重拉；
   * - 仅在真有会话归档时才失效 `sessions`；仅在有普通会话卡成功时才刷新会话交互与任务；
   * - `decision-inbox` 仅在整批末尾失效同步一次，期间用 `optimisticallyClearedKeys` 护住已完成卡片防回弹闪烁。
   */
  const syncAfterBatch = useCallback((result: DecisionBatchSubmitResult, runSessionId: string, runIsGlobal: boolean) => {
    lastBatchSyncAtRef.current = Date.now();
    const settledKeys = result.succeededCards.map(cardKey);
    const hasSessionSuccess = result.succeededCards.some(card => !isStewardProposalCard(card));
    const latestWorkstreams = result.latestWorkstreams;

    if (latestWorkstreams) {
      qc.setQueryData(workstreamsQueryKey, latestWorkstreams);
      if (result.workstreamsNeedsBackgroundSync) {
        void qc.invalidateQueries({ queryKey: workstreamsQueryKey, refetchType: 'active' });
      }
      const archivedAnySession = result.stewardApplied.some(item => item.archivedSessionIds.length > 0);
      if (archivedAnySession) {
        void qc.invalidateQueries({ queryKey: ['sessions'], refetchType: 'active' });
      }
      if (latestWorkstreams.steward.sessionId) {
        const sid = latestWorkstreams.steward.sessionId;
        void qc.invalidateQueries({ queryKey: ['events', sid], refetchType: 'active' });
        void qc.invalidateQueries({ queryKey: ['tasks', sid], refetchType: 'active' });
        void qc.invalidateQueries({ queryKey: ['session-usage', sid], refetchType: 'active' });
      }
    } else if (hasSessionSuccess) {
      // 仅普通会话卡提交时标记 workstreams 过期，留待切到看板时按需拉取，避免当下级联重拉卡顿。
      void qc.invalidateQueries({ queryKey: workstreamsQueryKey, refetchType: 'none' });
    }

    if (hasSessionSuccess && !runIsGlobal) {
      void qc.invalidateQueries({ queryKey: ['session-output-plugin-interactions', runSessionId] });
      void qc.invalidateQueries({ queryKey: ['tasks', runSessionId] });
    }

    void qc.invalidateQueries({ queryKey: ['decision-inbox'], refetchType: 'active' }).finally(() => {
      if (!settledKeys.length || activeSessionIdRef.current !== runSessionId) return;
      const settledSet = new Set(settledKeys);
      setOptimisticallyClearedKeys(current => {
        if (!current.size) return current;
        const next = new Set(current);
        for (const key of settledSet) next.delete(key);
        return next.size === current.size ? current : next;
      });
    });
  }, [qc]);

  const rawBatch = useMutation({
    mutationFn: async ({ cards, note }: { cards: DecisionInboxCard[]; note?: string }): Promise<DecisionBatchSubmitResult> => {
      const runSessionId = effectiveSessionId;
      const runIsGlobal = isGlobal;
      const isStillSameSession = () => activeSessionIdRef.current === runSessionId;
      const targetCards = cards.slice();
      const targetKeys = targetCards.map(cardKey);
      const draftsSnapshot: Record<string, InboxDraft | undefined> = { ...draftsRef.current };

      void qc.cancelQueries({ queryKey: ['decision-inbox'] });

      // 立即清空本批卡片旧错误，并将所有提交卡片切入「提交中」状态（0ms 即时视觉反馈）。
      setFailedCardErrors(current => {
        let changed = false;
        const next = { ...current };
        for (const key of targetKeys) {
          if (key in next) {
            delete next[key];
            changed = true;
          }
        }
        return changed ? next : current;
      });
      setBatchProgress({
        total: targetCards.length,
        completed: 0,
        failed: 0,
        submittingKeys: new Set(targetKeys),
        collapsingKeys: new Set()
      });

      const pendingCollapses: Promise<void>[] = [];
      const collapseDelayMs = shouldSkipCollapseMotion() ? 0 : COLLAPSE_DURATION_MS;

      const finalizeSucceededGroup = (groupCards: DecisionInboxCard[]) => {
        const groupKeys = groupCards.map(cardKey);
        optimisticRemove(groupCards);
        if (!isStillSameSession()) return;
        setOptimisticallyClearedKeys(current => {
          const next = new Set(current);
          for (const key of groupKeys) next.add(key);
          return next;
        });
        dropDrafts(groupCards);
        setBatchProgress(current => {
          if (!current) return current;
          const nextCollapsing = new Set(current.collapsingKeys);
          for (const key of groupKeys) nextCollapsing.delete(key);
          return { ...current, collapsingKeys: nextCollapsing };
        });
      };

      const onGroupSucceeded = (groupCards: DecisionInboxCard[]) => {
        const groupKeys = groupCards.map(cardKey);
        if (collapseDelayMs === 0 || !isStillSameSession()) {
          if (isStillSameSession()) {
            setBatchProgress(current => {
              if (!current) return current;
              const nextSubmitting = new Set(current.submittingKeys);
              for (const key of groupKeys) nextSubmitting.delete(key);
              return {
                ...current,
                completed: current.completed + groupCards.length,
                submittingKeys: nextSubmitting
              };
            });
          }
          finalizeSucceededGroup(groupCards);
          return;
        }
        setBatchProgress(current => {
          if (!current) return current;
          const nextSubmitting = new Set(current.submittingKeys);
          const nextCollapsing = new Set(current.collapsingKeys);
          for (const key of groupKeys) {
            nextSubmitting.delete(key);
            nextCollapsing.add(key);
          }
          return {
            ...current,
            completed: current.completed + groupCards.length,
            submittingKeys: nextSubmitting,
            collapsingKeys: nextCollapsing
          };
        });
        pendingCollapses.push(new Promise<void>(resolve => {
          const entry = {
            resolve,
            timer: setTimeout(() => {
              collapseTimersRef.current.delete(entry);
              finalizeSucceededGroup(groupCards);
              resolve();
            }, collapseDelayMs)
          };
          collapseTimersRef.current.add(entry);
        }));
      };

      const onGroupFailed = (groupCards: DecisionInboxCard[], errorMessage: string) => {
        if (!isStillSameSession()) return;
        const groupKeys = groupCards.map(cardKey);
        // 失败安全回滚：立刻解除提交中锁定并恢复原卡片展示，草稿原封不动保留，并附带清晰卡片级错误提示。
        setBatchProgress(current => {
          if (!current) return current;
          const nextSubmitting = new Set(current.submittingKeys);
          for (const key of groupKeys) nextSubmitting.delete(key);
          return {
            ...current,
            failed: current.failed + groupCards.length,
            submittingKeys: nextSubmitting
          };
        });
        setFailedCardErrors(current => {
          const next = { ...current };
          for (const key of groupKeys) next[key] = errorMessage;
          return next;
        });
      };

      try {
        const result = await executeDecisionBatch({
          cards: targetCards,
          drafts: draftsSnapshot,
          note,
          isGlobal: runIsGlobal,
          effectiveSessionId: runSessionId,
          concurrency: STEWARD_BATCH_CONCURRENCY,
          applySteward: (proposalId, input) => api.stewardApplyProposal(proposalId, input),
          dismissSteward: (proposalId, comment) => api.stewardDismissProposal(proposalId, comment),
          batchInteract: (sid, body) => api.batchInteract(sid, body),
          onGroupSucceeded,
          onGroupFailed
        });
        if (pendingCollapses.length > 0) {
          await Promise.all(pendingCollapses);
        }
        if (result.succeededCards.length > 0) {
          syncAfterBatch(result, runSessionId, runIsGlobal);
        }
        return result;
      } catch (error) {
        if (pendingCollapses.length > 0) {
          await Promise.all(pendingCollapses);
        }
        throw error;
      } finally {
        batchLockRef.current = false;
        if (isStillSameSession()) {
          setBatchProgress(null);
        }
      }
    }
  });

  // 同步防重复提交封装：在 React 尚未提交 isPending 重渲染的同一帧内即拦住重复点击或连按 ⌘↵。
  const batch = useMemo(() => {
    const safeMutate: typeof rawBatch.mutate = (variables, mutateOptions) => {
      if (!variables.cards.length || batchLockRef.current || rawBatch.isPending) return;
      batchLockRef.current = true;
      rawBatch.mutate(variables, mutateOptions);
    };
    const safeMutateAsync: typeof rawBatch.mutateAsync = async (variables, mutateOptions) => {
      if (!variables.cards.length || batchLockRef.current || rawBatch.isPending) {
        return {
          batchId: 'ignored_duplicate',
          submitted: [],
          alreadySubmitted: [],
          stewardApplied: [],
          stewardDismissed: [],
          failed: [] as DecisionBatchFailedItem[],
          succeededCards: []
        };
      }
      batchLockRef.current = true;
      return rawBatch.mutateAsync(variables, mutateOptions);
    };
    return {
      ...rawBatch,
      mutate: safeMutate,
      mutateAsync: safeMutateAsync
    };
  }, [rawBatch]);

  const dismiss = useMutation({
    mutationFn: (card: DecisionInboxCard) => api.dismissDecisionCard(effectiveSessionId, card.pluginId, card.instanceId, card.title),
    onMutate: card => {
      optimisticRemove([card]);
      dropDrafts([card]);
      clearCardError(cardKey(card));
    },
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
    batchProgress,
    failedCardErrors,
    clearCardError,
    dismiss,
    restore,
    refresh
  };
}

export type DecisionInboxController = ReturnType<typeof useDecisionInbox>;
