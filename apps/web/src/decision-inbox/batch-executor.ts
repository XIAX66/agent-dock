import {
  isStewardProposalCard,
  type BatchInteractionItemInput,
  type BatchInteractionResult,
  type DecisionInboxCard,
  type StewardApplyProposalInput,
  type StewardApplyProposalOutcome,
  type WorkstreamsSnapshot
} from '@agent-dock/agent-dock-shared';
import {
  cardKey,
  selectedProposalWorkstreamIds,
  stewardProposalOf,
  toBatchItem,
  type InboxDraft
} from './inbox-model';

/** 看板管家提案并发上限：既把多卡串行 RTT 压低 ~3x，又避免占满浏览器单域连接池影响 SSE/常规请求。 */
export const STEWARD_BATCH_CONCURRENCY = 3;

export interface DecisionBatchFailedItem {
  card: DecisionInboxCard;
  error: string;
}

export interface DecisionBatchProgress {
  total: number;
  completed: number;
  failed: number;
  /** 正在提交中的卡片键（卡片体折叠为紧凑 submitting 态，所有交互禁用）。 */
  submittingKeys: ReadonlySet<string>;
  /** 本批内已提交成功、正在播放平滑收起退场动画的卡片键。 */
  collapsingKeys: ReadonlySet<string>;
}

export interface DecisionBatchSubmitResult extends BatchInteractionResult {
  stewardApplied: StewardApplyProposalOutcome[];
  stewardDismissed: string[];
  failed: DecisionBatchFailedItem[];
  succeededCards: DecisionInboxCard[];
  latestWorkstreams?: WorkstreamsSnapshot;
  /** 并发提案响应乱序时，选出的快照若仍滞后于某项已落库提案，则由调用方静默补拉一次 workstreams。 */
  workstreamsNeedsBackgroundSync?: boolean;
}

export class DecisionBatchSubmitError extends Error {
  readonly failed: DecisionBatchFailedItem[];

  constructor(message: string, failed: DecisionBatchFailedItem[]) {
    super(message);
    this.name = 'DecisionBatchSubmitError';
    this.failed = failed;
  }
}

export interface ExecuteDecisionBatchInput {
  cards: DecisionInboxCard[];
  drafts: Readonly<Record<string, InboxDraft | undefined>>;
  note?: string;
  isGlobal: boolean;
  effectiveSessionId: string;
  concurrency?: number;
  applySteward: (proposalId: string, input: StewardApplyProposalInput) => Promise<WorkstreamsSnapshot>;
  dismissSteward: (proposalId: string, comment?: string) => Promise<WorkstreamsSnapshot>;
  batchInteract: (
    sessionId: string,
    body: { items: BatchInteractionItemInput[]; note?: string }
  ) => Promise<BatchInteractionResult>;
  onGroupSucceeded?: (cards: DecisionInboxCard[]) => void;
  onGroupFailed?: (cards: DecisionInboxCard[], error: string) => void;
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  const text = String(error ?? '').trim();
  return text || 'Submission failed';
}

/**
 * 执行决策收件箱多卡批量提交：
 * - 普通会话卡片（单次 `batch-interact`）与看板管家提案卡（受控并发池）两条链路并行推进；
 * - 每个子单元完成后立刻回调 `onGroupSucceeded` / `onGroupFailed`，驱动实时进度与逐批乐观收起；
 * - 单卡或单链路失败绝不中断其余卡片，也不丢弃失败卡片的用户草稿；全量失败时抛出 `DecisionBatchSubmitError`。
 */
export async function executeDecisionBatch(
  input: ExecuteDecisionBatchInput
): Promise<DecisionBatchSubmitResult> {
  const {
    cards,
    drafts,
    note,
    isGlobal,
    effectiveSessionId,
    applySteward,
    dismissSteward,
    batchInteract,
    onGroupSucceeded,
    onGroupFailed
  } = input;

  const stewardCards = cards.filter(isStewardProposalCard);
  const sessionCards = cards.filter(card => !isStewardProposalCard(card));
  const concurrency = Math.max(1, Math.floor(input.concurrency ?? STEWARD_BATCH_CONCURRENCY));

  const submitted: BatchInteractionResult['submitted'] = [];
  const alreadySubmitted: BatchInteractionResult['alreadySubmitted'] = [];
  const stewardApplied: StewardApplyProposalOutcome[] = [];
  const stewardDismissed: string[] = [];
  const failed: DecisionBatchFailedItem[] = [];
  const succeededCards: DecisionInboxCard[] = [];
  const workstreamSnapshots: WorkstreamsSnapshot[] = [];
  const resolvedStewardStatuses = new Map<string, 'applied' | 'dismissed'>();
  let batchId = `steward_${Date.now()}`;
  let task: unknown;

  const runStewardPool = async () => {
    if (!stewardCards.length) return;
    let cursor = 0;
    const workerCount = Math.min(concurrency, stewardCards.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < stewardCards.length) {
        const index = cursor++;
        const card = stewardCards[index]!;
        const draft = drafts[cardKey(card)];
        const proposal = stewardProposalOf(card);
        const comment = draft?.comment?.trim() || note?.trim() || undefined;
        try {
          if (draft?.decision === 'confirm') {
            const workstreamIds = proposal && proposal.kind === 'close_workstreams'
              ? selectedProposalWorkstreamIds(proposal, draft.selectedWorkstreamIds)
              : undefined;
            const archiveLinkedSessions = draft.archiveLinkedSessions ?? proposal?.archiveLinkedSessions ?? false;
            const snap = await applySteward(card.instanceId, {
              // 用户已在确认卡中显式选择确认放行风险
              force: true,
              ...(workstreamIds ? { workstreamIds } : {}),
              ...(archiveLinkedSessions ? { archiveLinkedSessions: true } : {}),
              ...(comment ? { comment } : {})
            });
            workstreamSnapshots.push(snap);
            resolvedStewardStatuses.set(card.instanceId, 'applied');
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
            const snap = await dismissSteward(card.instanceId, comment);
            workstreamSnapshots.push(snap);
            resolvedStewardStatuses.set(card.instanceId, 'dismissed');
            stewardDismissed.push(card.instanceId);
            submitted.push({
              pluginId: card.pluginId,
              instanceId: card.instanceId,
              title: card.title,
              summary: '已暂不执行'
            });
          }
          succeededCards.push(card);
          onGroupSucceeded?.([card]);
        } catch (error) {
          const message = errorMessageOf(error);
          failed.push({ card, error: message });
          onGroupFailed?.([card], message);
        }
      }
    });
    await Promise.all(workers);
  };

  const runSessionBatch = async () => {
    if (!sessionCards.length) return;
    if (isGlobal) {
      const message = 'Global decision inbox cannot submit session-scoped cards';
      for (const card of sessionCards) {
        failed.push({ card, error: message });
      }
      onGroupFailed?.(sessionCards, message);
      return;
    }
    try {
      const trimmedNote = note?.trim();
      const sessionResult = await batchInteract(effectiveSessionId, {
        items: sessionCards.map(card => toBatchItem(card, drafts[cardKey(card)]!)),
        ...(trimmedNote ? { note: trimmedNote } : {})
      });
      batchId = sessionResult.batchId;
      task = sessionResult.task;
      submitted.push(...sessionResult.submitted);
      alreadySubmitted.push(...sessionResult.alreadySubmitted);
      succeededCards.push(...sessionCards);
      onGroupSucceeded?.(sessionCards);
    } catch (error) {
      const message = errorMessageOf(error);
      for (const card of sessionCards) {
        failed.push({ card, error: message });
      }
      onGroupFailed?.(sessionCards, message);
    }
  };

  await Promise.all([runStewardPool(), runSessionBatch()]);

  if (succeededCards.length === 0 && failed.length > 0) {
    throw new DecisionBatchSubmitError(failed[0]!.error, failed);
  }

  let latestWorkstreams: WorkstreamsSnapshot | undefined;
  let workstreamsNeedsBackgroundSync = false;
  if (workstreamSnapshots.length > 0) {
    // 并发提交多个管家提案时响应可能乱序到达：挑选包含最多已落库提案结果的快照，若仍有滞后提案则修补状态并标记静默补拉。
    let bestSnap = workstreamSnapshots[workstreamSnapshots.length - 1]!;
    let bestStaleCount = Number.POSITIVE_INFINITY;
    for (let i = workstreamSnapshots.length - 1; i >= 0; i--) {
      const candidate = workstreamSnapshots[i]!;
      let staleCount = 0;
      for (const proposal of candidate.proposals ?? []) {
        if (proposal.status === 'pending' && resolvedStewardStatuses.has(proposal.id)) {
          staleCount += 1;
        }
      }
      if (staleCount < bestStaleCount) {
        bestStaleCount = staleCount;
        bestSnap = candidate;
        if (staleCount === 0) break;
      }
    }
    if (bestStaleCount > 0) {
      workstreamsNeedsBackgroundSync = true;
      latestWorkstreams = {
        ...bestSnap,
        proposals: (bestSnap.proposals ?? []).map(proposal => {
          const resolved = proposal.status === 'pending' ? resolvedStewardStatuses.get(proposal.id) : undefined;
          return resolved ? { ...proposal, status: resolved } : proposal;
        })
      };
    } else {
      latestWorkstreams = bestSnap;
    }
  }

  return {
    batchId,
    submitted,
    alreadySubmitted,
    ...(task ? { task } : {}),
    stewardApplied,
    stewardDismissed,
    failed,
    succeededCards,
    ...(latestWorkstreams ? { latestWorkstreams } : {}),
    ...(workstreamsNeedsBackgroundSync ? { workstreamsNeedsBackgroundSync: true } : {})
  };
}

/** 构造按钮发送中的双语进度文案。 */
export function formatDecisionBatchProgressLabel(
  progress: Pick<DecisionBatchProgress, 'total' | 'completed'> | null | undefined,
  L: (zh: string, en: string) => string
): string {
  if (progress && progress.total > 1) {
    return L(`发送中 ${progress.completed}/${progress.total}`, `Sending ${progress.completed}/${progress.total}`);
  }
  return L('发送中…', 'Sending…');
}

/** 构造整批部分失败时的双语 Toast 提示文案。 */
export function formatPartialFailureToast(
  succeededCount: number,
  failed: readonly DecisionBatchFailedItem[],
  L: (zh: string, en: string) => string
): string {
  const firstError = failed[0]?.error;
  const base = L(
    `已处理 ${succeededCount} 项，${failed.length} 项失败（已保留草稿）`,
    `Processed ${succeededCount}, ${failed.length} failed (drafts kept)`
  );
  return firstError ? `${base}${L('：', ': ')}${firstError}` : base;
}
