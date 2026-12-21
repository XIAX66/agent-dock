import { useCallback, useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { DecisionInboxCard, DecisionInboxSnapshot } from '@agent-dock/agent-dock-shared';
import { api } from '../api';
import { cardKey, isDraftComplete, loadInboxDrafts, saveInboxDrafts, toBatchItem, type InboxDraft } from './inbox-model';

export const decisionInboxQueryKey = (sessionId: string) => ['decision-inbox', sessionId] as const;

/**
 * 决策收件箱数据层：快照轮询 + 本地草稿 + 单张快答 / 聚合作答 / 跳过。
 * 会话状态一变（每轮结束）就重拉，保证胶囊计数与按轮次过时的判断实时准确。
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
  const query = useQuery({
    queryKey: decisionInboxQueryKey(sessionId),
    queryFn: () => api.decisionInbox(sessionId),
    enabled: options.enabled,
    staleTime: 4_000,
    refetchInterval: options.enabled ? 30_000 : false,
    refetchOnWindowFocus: true
  });
  useEffect(() => {
    if (!options.enabled) return;
    void qc.invalidateQueries({ queryKey: decisionInboxQueryKey(sessionId) });
  }, [options.enabled, options.sessionState, options.refreshKey, qc, sessionId]);

  const [drafts, setDrafts] = useState<Record<string, InboxDraft>>(() => loadInboxDrafts(sessionId));
  useEffect(() => { setDrafts(loadInboxDrafts(sessionId)); }, [sessionId]);
  useEffect(() => { saveInboxDrafts(sessionId, drafts); }, [drafts, sessionId]);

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
    void qc.invalidateQueries({ queryKey: decisionInboxQueryKey(sessionId) });
    // 询问卡的「跳过 / 撤销」走原生交互记录：必须同步刷新会话交互映射，原对话卡片与收件箱才会一起回到待答态。
    void qc.invalidateQueries({ queryKey: ['session-output-plugin-interactions', sessionId] });
    void qc.invalidateQueries({ queryKey: ['tasks', sessionId] });
  }, [qc, sessionId]);

  const dropDrafts = useCallback((cards: DecisionInboxCard[]) => {
    const keys = new Set(cards.map(cardKey));
    setDrafts(current => Object.fromEntries(Object.entries(current).filter(([key]) => !keys.has(key))));
  }, []);

  /** 乐观移除：提交后先从快照里拿掉，避免胶囊闪回旧计数。 */
  const optimisticRemove = useCallback((cards: DecisionInboxCard[]) => {
    const keys = new Set(cards.map(cardKey));
    qc.setQueryData<DecisionInboxSnapshot>(decisionInboxQueryKey(sessionId), current => current ? {
      ...current,
      active: current.active.filter(card => !keys.has(cardKey(card))),
      possiblyStale: current.possiblyStale.filter(card => !keys.has(cardKey(card)))
    } : current);
  }, [qc, sessionId]);

  const batch = useMutation({
    mutationFn: async ({ cards, note }: { cards: DecisionInboxCard[]; note?: string }) => api.batchInteract(sessionId, {
      items: cards.map(card => toBatchItem(card, drafts[cardKey(card)]!)),
      ...(note?.trim() ? { note: note.trim() } : {})
    }),
    onSuccess: (_result, variables) => {
      optimisticRemove(variables.cards);
      dropDrafts(variables.cards);
      refresh();
    }
  });

  const dismiss = useMutation({
    mutationFn: (card: DecisionInboxCard) => api.dismissDecisionCard(sessionId, card.pluginId, card.instanceId, card.title),
    onMutate: card => { optimisticRemove([card]); dropDrafts([card]); },
    onSettled: () => refresh()
  });

  const restore = useMutation({
    mutationFn: (card: DecisionInboxCard) => api.restoreDecisionCard(sessionId, card.pluginId, card.instanceId),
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
