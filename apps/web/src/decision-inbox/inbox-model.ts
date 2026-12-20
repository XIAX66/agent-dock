import {
  isStewardProposalCard,
  type AskUserQuestionSpec,
  type BatchInteractionItemInput,
  type ConfirmActionSpec,
  type DecisionInboxCard,
  type DeclarativeOutputPluginSpec,
  type StewardActionProposal
} from '@agent-dock/agent-dock-shared';

/** 收件箱里每张卡的本地草稿（按 sessionId + 卡片键持久化，关抽屉 / 刷新都不丢）。 */
export interface InboxDraft {
  answers: Record<string, string[]>;
  other: Record<string, string>;
  decision?: 'confirm' | 'cancel';
  comment?: string;
  action?: string;
  /** 管家提案卡逐项勾选的事项 ID 子集（未设置时默认全选提案里的全部目标事项）。 */
  selectedWorkstreamIds?: string[];
  /** 管家提案卡是否勾选联动归档关联的已结束普通会话。 */
  archiveLinkedSessions?: boolean;
}

export const emptyDraft = (): InboxDraft => ({ answers: {}, other: {} });

export function cardKey(card: Pick<DecisionInboxCard, 'pluginId' | 'instanceId'>) {
  return `${card.pluginId}:${card.instanceId}`;
}

export function askSpec(card: DecisionInboxCard): AskUserQuestionSpec | undefined {
  return card.kind === 'ask' ? card.spec as AskUserQuestionSpec : undefined;
}

export function confirmSpec(card: DecisionInboxCard): ConfirmActionSpec | undefined {
  return card.kind === 'confirm' ? card.spec as ConfirmActionSpec : undefined;
}

export function declarativeSpec(card: DecisionInboxCard): DeclarativeOutputPluginSpec | undefined {
  return card.kind === 'declarative' ? card.spec as DeclarativeOutputPluginSpec : undefined;
}

export function stewardProposalOf(card: DecisionInboxCard): StewardActionProposal | undefined {
  return isStewardProposalCard(card) ? card.stewardProposal : undefined;
}

/** 获取管家提案卡当前选中的事项 ID 集合（默认全选提案中的全部开放目标）。 */
export function selectedProposalWorkstreamIds(proposal: StewardActionProposal, selected?: readonly string[]): string[] {
  const available = proposal.items?.map(item => item.id) ?? proposal.workstreamIds ?? [];
  if (selected === undefined) return available;
  const set = new Set(selected);
  return available.filter(id => set.has(id));
}

/** 实时重算当前勾选子集的风险等级：若用户取消勾选了唯一未合入事项，高风险态立即降级。 */
export function selectedProposalRisk(
  proposal: StewardActionProposal,
  selected?: readonly string[],
  archiveLinkedSessions?: boolean
): 'low' | 'medium' | 'high' {
  if (proposal.kind !== 'close_workstreams') return proposal.risk ?? 'low';
  const ids = new Set(selectedProposalWorkstreamIds(proposal, selected));
  const picked = (proposal.items ?? []).filter(item => ids.has(item.id));
  if (picked.some(item => item.unmerged || item.activeTaskCount > 0 || item.activeSessionCount > 0)) return 'high';
  const archive = archiveLinkedSessions ?? proposal.archiveLinkedSessions ?? false;
  if (picked.length >= 3 || archive) return 'medium';
  return 'low';
}

/** 统计当前勾选子集关联的可安全归档已结束普通会话数（去重）。 */
export function archivableSessionCountForSelection(proposal: StewardActionProposal, selected?: readonly string[]): number {
  const ids = new Set(selectedProposalWorkstreamIds(proposal, selected));
  const sessions = new Set<string>();
  for (const item of proposal.items ?? []) {
    if (!ids.has(item.id)) continue;
    for (const sid of item.archivableSessionIds) sessions.add(sid);
  }
  return sessions.size;
}

/** 声明式卡片只有「纯按钮、无表单字段」时才能在收件箱里就地作答，否则引导回原对话。 */
export function canAnswerInline(card: DecisionInboxCard): boolean {
  if (card.kind !== 'declarative') return true;
  const spec = declarativeSpec(card);
  return Boolean(spec && spec.actions.length > 0 && spec.fields.length === 0);
}

export function isDraftComplete(card: DecisionInboxCard, draft: InboxDraft | undefined): boolean {
  if (!draft) return false;
  if (card.kind === 'confirm') {
    if (!draft.decision) return false;
    const proposal = stewardProposalOf(card);
    if (proposal && draft.decision === 'confirm' && proposal.kind === 'close_workstreams') {
      return selectedProposalWorkstreamIds(proposal, draft.selectedWorkstreamIds).length > 0;
    }
    return true;
  }
  if (card.kind === 'declarative') return canAnswerInline(card) && Boolean(draft.action);
  const spec = askSpec(card);
  if (!spec?.questions.length) return false;
  return spec.questions.every(q => (draft.answers[q.id]?.length ?? 0) > 0 || Boolean(draft.other[q.id]?.trim()));
}

/** 键盘 1–9 作答时的目标问题：第一个还没答的问题（全答完则最后一个）。 */
export function keyQuestionId(card: DecisionInboxCard, draft: InboxDraft | undefined): string | undefined {
  const spec = askSpec(card);
  if (!spec?.questions.length) return undefined;
  const pending = spec.questions.find(q => !((draft?.answers[q.id]?.length ?? 0) > 0 || draft?.other[q.id]?.trim()));
  return (pending ?? spec.questions[spec.questions.length - 1]!).id;
}

export function pickOption(card: DecisionInboxCard, draft: InboxDraft | undefined, questionId: string, value: string): InboxDraft {
  const base = draft ?? emptyDraft();
  const question = askSpec(card)?.questions.find(q => q.id === questionId);
  const current = base.answers[questionId] ?? [];
  const next = question?.multi
    ? (current.includes(value) ? current.filter(item => item !== value) : [...current, value])
    : [value];
  return { ...base, answers: { ...base.answers, [questionId]: next } };
}

export function toBatchItem(card: DecisionInboxCard, draft: InboxDraft): BatchInteractionItemInput {
  const title = card.title;
  if (card.kind === 'confirm') {
    const spec = confirmSpec(card)!;
    return {
      pluginId: card.pluginId,
      instanceId: card.instanceId,
      title,
      decision: draft.decision!,
      decisionLabel: draft.decision === 'confirm' ? spec.confirmLabel : spec.cancelLabel,
      ...(spec.risk ? { risk: spec.risk } : {}),
      ...(draft.comment?.trim() ? { comment: draft.comment.trim() } : {})
    };
  }
  if (card.kind === 'declarative') {
    const spec = declarativeSpec(card)!;
    const action = spec.actions.find(item => item.value === draft.action);
    return {
      pluginId: card.pluginId,
      instanceId: card.instanceId,
      title,
      actionValue: draft.action!,
      ...(action?.label ? { actionLabel: action.label } : {})
    };
  }
  const spec = askSpec(card)!;
  return {
    pluginId: card.pluginId,
    instanceId: card.instanceId,
    title,
    answers: spec.questions.map(question => {
      const values = draft.answers[question.id] ?? [];
      const other = draft.other[question.id]?.trim();
      return {
        questionId: question.id,
        prompt: question.prompt,
        selectedValues: values,
        selectedLabels: values.map(value => question.options.find(option => option.value === value)?.label ?? value),
        ...(other ? { otherText: other } : {})
      };
    })
  };
}

const DRAFTS_PREFIX = 'agentdock.inbox-drafts.';

export function loadInboxDrafts(sessionId: string): Record<string, InboxDraft> {
  try {
    const raw = localStorage.getItem(`${DRAFTS_PREFIX}${sessionId}`);
    return raw ? JSON.parse(raw) as Record<string, InboxDraft> : {};
  } catch {
    return {};
  }
}

export function saveInboxDrafts(sessionId: string, drafts: Record<string, InboxDraft>) {
  try {
    const key = `${DRAFTS_PREFIX}${sessionId}`;
    if (!Object.keys(drafts).length) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(drafts));
  } catch {
    // ignore quota / privacy mode
  }
}

/** 在原对话流里找到这张卡（定位原对话）。 */
export function findTimelineCard(root: ParentNode, instanceId: string): HTMLElement | null {
  const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(instanceId) : instanceId.replace(/"/g, '\\"');
  // 同一 instanceId 可能先后出现（重答后仍保留旧卡），定位时取最后一张。
  const all = root.querySelectorAll<HTMLElement>(
    `[data-ask-card-id="${escaped}"], [data-confirm-card-id="${escaped}"], [data-output-plugin-instance="${escaped}"]`
  );
  return all.length ? all[all.length - 1]! : null;
}
