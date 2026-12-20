import type {
  AskUserQuestionSpec,
  BatchInteractionItemInput,
  ConfirmActionSpec,
  DecisionInboxCard,
  DeclarativeOutputPluginSpec
} from '@agent-dock/agent-dock-shared';

/** 收件箱里每张卡的本地草稿（按 sessionId + 卡片键持久化，关抽屉 / 刷新都不丢）。 */
export interface InboxDraft {
  answers: Record<string, string[]>;
  other: Record<string, string>;
  decision?: 'confirm' | 'cancel';
  comment?: string;
  action?: string;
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

/** 声明式卡片只有「纯按钮、无表单字段」时才能在收件箱里就地作答，否则引导回原对话。 */
export function canAnswerInline(card: DecisionInboxCard): boolean {
  if (card.kind !== 'declarative') return true;
  const spec = declarativeSpec(card);
  return Boolean(spec && spec.actions.length > 0 && spec.fields.length === 0);
}

export function isDraftComplete(card: DecisionInboxCard, draft: InboxDraft | undefined): boolean {
  if (!draft) return false;
  if (card.kind === 'confirm') return Boolean(draft.decision);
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
