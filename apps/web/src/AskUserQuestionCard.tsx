import { memo, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ListChecks,
  MessageCircleQuestion,
  PenLine,
  SkipForward,
  Sparkles
} from 'lucide-react';
import {
  isAskUserQuestionSkipped,
  type AskUserQuestionAnswerItem,
  type AskUserQuestionAnswerPayload,
  type AskUserQuestionItem,
  type AskUserQuestionSpec
} from '@agent-dock/agent-dock-shared';
import { AskCardClamp } from './AskCardClamp';
import { Disclosure } from './Disclosure';
import { Spinner } from './Loaders';
import { UserMessageTime } from './SendTimeHint';
import { InteractionSourceBadge } from './output-plugins/InteractionSourceBadge';
import { useBi, useLocale } from './i18n';
import { useActiveShellMode } from './mobile/shell-mode';
import { useIsTouchOrMobile } from './mobile-ui';
import { createCompositionGuard, type CompositionGuard } from './composer-keyboard';
import {
  classifyAskOtherKeyDown,
  focusAskQuestionControl,
  formatAskIncompleteHint,
  resolveAskOtherPlaceholder
} from './ask-user-question-input';
import {
  buildAnsweredQuestionViews,
  shouldCollapseAskAnswerCard,
  type AnsweredQuestionView
} from './ask-card-collapse';

interface QuestionDraftState {
  selectedValues: string[];
  otherSelected: boolean;
  otherText: string;
}

type DraftMap = Record<string, QuestionDraftState>;

/**
 * 判断当前浏览器是否存在覆盖目标元素（或其内部文本）的非空文本选区。
 * 用于在用户拖拽选中选项文案后松开鼠标时，避免误触单选/多选状态切换。
 */
export function hasActiveTextSelection(
  target?: Node | null,
  selection: Selection | null = typeof window !== 'undefined' ? window.getSelection() : null
): boolean {
  if (!selection || selection.isCollapsed) return false;
  if (selection.toString().length === 0) return false;
  if (!target) return true;

  if (typeof selection.containsNode === 'function') {
    try {
      if (selection.containsNode(target, true)) return true;
    } catch {
      // Fallback below if containsNode throws on detached nodes
    }
  }

  const overlapsTarget = (node: Node | null | undefined): boolean => {
    if (!node) return false;
    if (node === target) return true;
    if (typeof target.contains === 'function' && target.contains(node)) return true;
    if (typeof node.contains === 'function' && node.contains(target)) return true;
    return false;
  };

  if (overlapsTarget(selection.anchorNode) || overlapsTarget(selection.focusNode)) {
    return true;
  }

  if (selection.rangeCount > 0 && typeof selection.getRangeAt === 'function') {
    try {
      const range = selection.getRangeAt(0);
      if (
        overlapsTarget(range.startContainer)
        || overlapsTarget(range.endContainer)
        || overlapsTarget(range.commonAncestorContainer)
      ) {
        return true;
      }
    } catch {
      // Ignore range errors
    }
  }

  return false;
}

/** 自定义 role="radio" / role="checkbox" 选项控件的键盘激活键（Space / Enter）。 */
export function isAskOptionActivationKey(key: string): boolean {
  return key === ' ' || key === 'Spacebar' || key === 'Enter';
}

function initialDrafts(spec: AskUserQuestionSpec): DraftMap {
  const result: DraftMap = {};
  for (const question of spec.questions) {
    result[question.id] = {
      selectedValues: [],
      otherSelected: question.options.length === 0 && question.allowOther,
      otherText: ''
    };
  }
  return result;
}

function isQuestionAnswered(question: AskUserQuestionItem, draft: QuestionDraftState | undefined): boolean {
  if (!draft) return false;
  if (draft.selectedValues.length > 0) return true;
  if (question.allowOther && draft.otherSelected && draft.otherText.trim().length > 0) return true;
  return false;
}

function buildSubmittedAnswers(spec: AskUserQuestionSpec, drafts: DraftMap): AskUserQuestionAnswerItem[] {
  return spec.questions.map(question => {
    const draft = drafts[question.id] ?? { selectedValues: [], otherSelected: false, otherText: '' };
    const optionMap = new Map(question.options.map(opt => [opt.value, opt.label]));
    const selectedValues = draft.selectedValues.filter(value => optionMap.has(value));
    const selectedLabels = selectedValues.map(value => optionMap.get(value)!);
    const otherText = question.allowOther && draft.otherSelected ? draft.otherText.trim() : '';
    return {
      questionId: question.id,
      prompt: question.prompt,
      selectedValues,
      selectedLabels,
      ...(otherText ? { otherText } : {})
    };
  });
}

/** 流式输出阶段末尾出现未闭合 `<agentdock-ask-user-question` 时的轻盈占位，彻底隐藏裸 XML 源码。 */
export const AskUserQuestionStreamingPlaceholder = memo(function AskUserQuestionStreamingPlaceholder({
  title
}: {
  title?: string;
}) {
  const L = useBi();
  return (
    <div
      role="status"
      aria-live="polite"
      data-ask-streaming-placeholder=""
      className="ui-timeline-item my-3 flex max-w-[78ch] items-center gap-2.5 rounded-2xl border border-zinc-200 bg-zinc-50/80 px-3.5 py-2.5 text-[13px] text-zinc-600"
    >
      <span className="h-2 w-2 shrink-0 rounded-full bg-sky-500 ui-live-dot"/>
      <MessageCircleQuestion size={15} className="shrink-0 text-sky-600"/>
      <span className="ui-shimmer-text min-w-0 truncate font-medium">
        {title ? L(`正在生成「${title}」选项…`, `Generating options for "${title}"…`) : L("正在生成选项…", "Generating options…")}
      </span>
    </div>
  );
});

/** 已回答卡片里的「原始态」：完整保留每道题的原始选项，仅用样式区分已选/未选。 */
const AnsweredOriginalQuestion = memo(function AnsweredOriginalQuestion({
  view,
  index,
  total,
  isAssistant
}: {
  view: AnsweredQuestionView;
  index: number;
  total: number;
  isAssistant: boolean;
}) {
  const L = useBi();
  return (
    <div data-ask-original-question={view.questionId} className="py-2 text-[12.5px] leading-5">
      <div className="flex items-start gap-2">
        <span className="mt-0.5 inline-flex h-[18px] min-w-[20px] shrink-0 items-center justify-center rounded-md bg-zinc-100 px-1 font-mono text-[10px] font-bold tracking-wide text-zinc-500">
          {total > 1 ? `Q${index + 1}` : 'Q'}
        </span>
        <span className="min-w-0 flex-1 text-zinc-700 [overflow-wrap:anywhere]">{view.prompt}</span>
        {view.multi && (
          <span className="mt-0.5 shrink-0 rounded-full border border-sky-200 bg-sky-50 px-1.5 py-px text-[10px] font-medium text-sky-700">
            {L("多选", "Multi")}
          </span>
        )}
      </div>

      <div className="mt-1.5 space-y-0.5 pl-6">
        {view.options.map(option => {
          const chipTone = option.selected
            ? isAssistant
              ? 'ui-kitten-chip'
              : 'border-emerald-200/80 bg-emerald-50/60'
            : 'border-transparent';
          return (
            <div
              key={option.value}
              data-ask-original-option={option.value}
              data-selected={option.selected ? 'true' : 'false'}
              className={`flex items-start gap-2 rounded-lg border px-2 py-1 ${chipTone}`}
            >
              <span
                aria-hidden="true"
                className={`mt-0.5 grid h-[15px] w-[15px] shrink-0 place-items-center border ${
                  view.multi ? 'rounded-[4px]' : 'rounded-full'
                } ${
                  option.selected
                    ? isAssistant
                      ? 'ui-kitten-check'
                      : 'border-emerald-500 bg-emerald-500 text-white'
                    : 'border-zinc-300 bg-[rgb(var(--surface))]'
                }`}
              >
                {option.selected && <Check size={9} strokeWidth={3} className="ui-icon-pop"/>}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-1.5">
                  <span className={`text-[12.5px] leading-5 [overflow-wrap:anywhere] ${
                    option.selected ? 'font-medium text-zinc-900' : 'text-zinc-500'
                  }`}>
                    {option.label}
                  </span>
                  {option.recommended && (
                    <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-sky-200 bg-sky-50 px-1.5 py-px text-[10px] font-medium leading-4 text-sky-700">
                      <Sparkles size={9} className="shrink-0"/>
                      {L("推荐", "Recommended")}
                    </span>
                  )}
                </span>
                {option.description && (
                  <span className={`mt-0.5 block text-[11.5px] leading-4 [overflow-wrap:anywhere] ${
                    option.selected ? 'text-zinc-600' : 'text-zinc-400'
                  }`}>
                    {option.description}
                  </span>
                )}
              </span>
            </div>
          );
        })}

        {view.allowOther && (
          <div
            data-ask-original-other={view.questionId}
            data-selected={view.otherSelected ? 'true' : 'false'}
            className={`flex items-start gap-2 rounded-lg border px-2 py-1 ${
              view.otherSelected
                ? isAssistant
                  ? 'ui-kitten-chip'
                  : 'border-emerald-200/80 bg-emerald-50/60'
                : 'border-transparent'
            }`}
          >
            <span
              aria-hidden="true"
              className={`mt-0.5 grid h-[15px] w-[15px] shrink-0 place-items-center border ${
                view.multi ? 'rounded-[4px]' : 'rounded-full'
              } ${
                view.otherSelected
                  ? isAssistant
                    ? 'ui-kitten-check'
                    : 'border-emerald-500 bg-emerald-500 text-white'
                  : 'border-zinc-300 bg-[rgb(var(--surface))] text-zinc-400'
              }`}
            >
              {view.otherSelected ? <Check size={9} strokeWidth={3} className="ui-icon-pop"/> : <PenLine size={8}/>}
            </span>
            <span className="min-w-0 flex-1">
              <span className={`block text-[12.5px] leading-5 ${
                view.otherSelected ? 'font-medium text-zinc-900' : 'text-zinc-500'
              }`}>
                {L("其他 / 自定义回答", "Other / Custom answer")}
              </span>
              {view.otherText ? (
                <span className="mt-0.5 block whitespace-pre-wrap text-[12px] leading-5 text-zinc-700 [overflow-wrap:anywhere]">
                  {view.otherText}
                </span>
              ) : (
                <span className="mt-0.5 block text-[11px] leading-4 text-zinc-400">{L("未填写", "Not used")}</span>
              )}
            </span>
          </div>
        )}

        {!view.answered && (
          <span className="block pl-0.5 text-[11px] text-zinc-400">{L("（未作答）", "(Unanswered)")}</span>
        )}
      </div>
    </div>
  );
});

/** 原始选项面板的展开容器：grid-template-rows 0fr↔1fr，高度与透明度同步过渡。 */
function AskCardReveal({ open, id, children }: { open: boolean; id: string; children: ReactNode }) {
  return (
    <div
      id={id}
      aria-hidden={!open}
      inert={!open}
      data-open={open ? 'true' : 'false'}
      className={`grid transition-[grid-template-rows,opacity] duration-[240ms] ease-[cubic-bezier(.16,1,.3,1)] ${
        open ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'
      }`}
    >
      <div className="min-h-0 overflow-hidden">{children}</div>
    </div>
  );
}

/** 助手轮次末尾的交互询问卡片（支持单选 / 多选 / 多题 / 推荐项 / 说明 / 自定义「其他」输入 / 跳过关闭态 / 已答锁定态）。 */
export const AskUserQuestionCard = memo(function AskUserQuestionCard({
  spec,
  answered,
  disabled = false,
  disabledReason,
  submitting = false,
  error,
  onSubmit,
  onSkip
}: {
  spec: AskUserQuestionSpec;
  answered?: AskUserQuestionAnswerPayload;
  disabled?: boolean;
  disabledReason?: string;
  submitting?: boolean;
  error?: string;
  onSubmit?(answers: AskUserQuestionAnswerItem[]): void | Promise<void>;
  onSkip?(): void | Promise<void>;
}) {
  const L = useBi();
  const locale = useLocale();
  const isPhoneShell = useActiveShellMode() === 'phone';
  const isTouchOrMobile = useIsTouchOrMobile();
  const isMobileInput = isPhoneShell || isTouchOrMobile;
  const sectionRef = useRef<HTMLElement>(null);
  const imeGuardsRef = useRef<Map<string, CompositionGuard>>(new Map());
  const getImeGuard = (questionId: string): CompositionGuard => {
    let guard = imeGuardsRef.current.get(questionId);
    if (!guard) {
      guard = createCompositionGuard();
      imeGuardsRef.current.set(questionId, guard);
    }
    return guard;
  };
  const [drafts, setDrafts] = useState<DraftMap>(() => initialDrafts(spec));
  const [pendingAction, setPendingAction] = useState<'submit' | 'skip' | null>(null);
  const [incompleteHint, setIncompleteHint] = useState<string | null>(null);
  const [showOriginal, setShowOriginal] = useState(false);
  const [originalExpanded, setOriginalExpanded] = useState(false);
  const originalDetailId = useId();
  const answeredQuestionViews = useMemo(
    () => (answered ? buildAnsweredQuestionViews(spec, answered.answers) : []),
    [answered, spec]
  );

  const answeredCount = useMemo(
    () => spec.questions.filter(q => isQuestionAnswered(q, drafts[q.id])).length,
    [spec.questions, drafts]
  );
  const allAnswered = answeredCount === spec.questions.length && spec.questions.length > 0;
  const multiQuestion = spec.questions.length > 1;

  // 已跳过态：优雅收口为轻量只读关闭卡，不触发任何额外 Agent 执行轮次，彻底禁止重复操作
  if (answered && isAskUserQuestionSkipped(answered)) {
    return (
      <section
        aria-label={spec.title
          ? L(`${spec.title}（已跳过）`, `${spec.title} (Skipped)`)
          : L("询问卡片（已跳过）", "Question Card (Skipped)")}
        data-ask-card=""
        data-ask-card-id={spec.id}
        data-ask-card-state="skipped"
        data-ask-card-source={answered.source}
        className="ui-timeline-item my-3 max-w-[78ch] select-text overflow-hidden rounded-2xl border border-zinc-200/85 bg-[rgb(var(--surface))]"
      >
        <div className="flex flex-wrap items-center gap-2 bg-zinc-50/75 px-3.5 py-2.5">
          <span className="grid h-6 w-6 shrink-0 place-items-center rounded-lg border border-zinc-200 bg-zinc-100 text-zinc-500">
            <SkipForward size={13} className="ui-icon-pop"/>
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-[13px] font-semibold text-zinc-700">
                {spec.title || L("询问已跳过", "Question Skipped")}
              </span>
              <span
                data-ask-skipped-badge=""
                className="rounded-full border border-zinc-200 bg-zinc-100 px-1.5 py-px text-[11px] font-medium text-zinc-500"
              >
                {L("已跳过", "Skipped")}
              </span>
            </div>
            <p className="mb-0 mt-0.5 text-[12px] leading-4 text-zinc-500 [overflow-wrap:anywhere]">
              {L("已关闭此询问，未触发新的回复轮次", "Dismissed without triggering an extra Agent turn")}
            </p>
          </div>
          <InteractionSourceBadge
            source={answered.source}
            actorName={answered.answeredBy}
            responderName={answered.responderName}
            dataAttr="ask"
          />
        </div>
      </section>
    );
  }

  // 已回答态：优雅锁定为只读摘要卡，彻底禁止重复提交
  if (answered) {
    const isAssistant = answered.source === 'assistant';
    return (
      <section
        aria-label={spec.title ? L(`${spec.title}（${isAssistant ? '小猫已代答' : '已回答'}）`, `${spec.title} (${isAssistant ? 'Kitten Answered' : 'Answered'})`) : (isAssistant ? L("询问卡片（小猫已代答）", "Question Card (Kitten Answered)") : L("询问卡片（已回答）", "Question Card (Answered)"))}
        data-ask-card=""
        data-ask-card-id={spec.id}
        data-ask-card-state="answered"
        data-ask-card-source={answered.source}
        className={`ui-timeline-item my-3 max-w-[78ch] select-text overflow-hidden rounded-2xl border bg-[rgb(var(--surface))] ${
          isAssistant ? 'ui-kitten-card' : 'border-emerald-200/80'
        }`}
      >
        <div
          className={`flex flex-wrap items-center gap-2 border-b border-zinc-200/75 px-3.5 py-2.5 ${
            isAssistant ? 'ui-kitten-card-header' : 'bg-emerald-50/55'
          }`}
        >
          <span
            className={`grid h-6 w-6 shrink-0 place-items-center rounded-lg border ${
              isAssistant
                ? 'ui-kitten-icon-box'
                : 'border-emerald-200 bg-emerald-50 text-emerald-700'
            }`}
          >
            <Check size={13} className="ui-icon-pop"/>
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-[13px] font-semibold text-zinc-900">
                {spec.title || L("询问已确认", "Question Confirmed")}
              </span>
              <span
                className={`rounded-full border px-1.5 py-px text-[11px] font-medium ${
                  isAssistant
                    ? 'ui-kitten-chip'
                    : 'border-emerald-200 bg-emerald-50 text-emerald-700'
                }`}
              >
                {isAssistant ? L("已代答", "Answered") : L("已回答", "Answered")}
              </span>
            </div>
          </div>
          <InteractionSourceBadge
            source={answered.source}
            actorName={answered.answeredBy}
            responderName={answered.responderName}
            dataAttr="ask"
          />
        </div>

        <div className="divide-y divide-zinc-200/60 px-3.5 py-1">
          {answered.answers.map((item, idx) => (
            <div key={`${item.questionId}-${idx}`} className="py-2 text-[12.5px] leading-5">
              <div className="flex items-start gap-2 text-zinc-500">
                <span className="mt-0.5 shrink-0 font-mono text-[11px] font-semibold text-zinc-400">
                  {answered.answers.length > 1 ? `Q${idx + 1}` : 'Q'}
                </span>
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{item.prompt}</span>
              </div>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5 pl-6">
                {item.selectedLabels.map((label, labelIdx) => (
                  <span
                    key={`${label}-${labelIdx}`}
                    className={`inline-flex max-w-full items-center gap-1 rounded-md border px-2 py-0.5 text-[12px] font-medium [overflow-wrap:anywhere] ${
                      isAssistant
                        ? 'ui-kitten-chip'
                        : 'border-emerald-200/80 bg-emerald-50/70 text-emerald-800'
                    }`}
                  >
                    <Check size={11} className="shrink-0"/>
                    <span>{label}</span>
                  </span>
                ))}
                {item.otherText?.trim() && (
                  <span className="inline-flex max-w-full items-start gap-1.5 rounded-md border border-zinc-200 bg-zinc-50 px-2 py-1 text-[12px] leading-5 text-zinc-700 [overflow-wrap:anywhere]">
                    {item.selectedLabels.length > 0 && (
                      <span className="mt-0.5 shrink-0 whitespace-nowrap rounded bg-zinc-200/75 px-1 py-px text-[10px] font-medium leading-4 text-zinc-600">{isAssistant ? L("理由", "Reason") : L("补充", "Note")}</span>
                    )}
                    <span className="min-w-0 flex-1">{item.otherText}</span>
                  </span>
                )}
              </div>
            </div>
          ))}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3.5 pb-1.5 pt-0.5">
          <span className="min-w-0 text-[11px] leading-4 text-zinc-400 [overflow-wrap:anywhere]">
            {L("已保留本题全部原始选项与最终选择", "All original options and your choices are kept")}
          </span>
          <button
            type="button"
            data-ask-toggle-original=""
            aria-expanded={showOriginal}
            aria-controls={originalDetailId}
            onClick={() => {
              setShowOriginal(current => {
                if (current) setOriginalExpanded(false);
                return !current;
              });
            }}
            className="ui-press inline-flex shrink-0 items-center gap-1 rounded-lg border border-zinc-200 bg-[rgb(var(--surface))] px-2 py-1 text-[11.5px] font-medium text-zinc-600 transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900 aria-expanded:border-sky-200 aria-expanded:bg-sky-50/60 aria-expanded:text-sky-700"
          >
            <ListChecks size={12} className="shrink-0"/>
            <span>{showOriginal ? L("收起原始", "Hide original") : L("查看原始", "View original")}</span>
          </button>
        </div>

        <AskCardReveal open={showOriginal} id={originalDetailId}>
          <div
            data-ask-original=""
            className="border-t border-zinc-200/60 px-3.5 pb-1 pt-1"
          >
            <AskCardClamp
              collapsed={!originalExpanded}
              onToggle={() => setOriginalExpanded(current => !current)}
              expandLabel={L(`展开全部（共 ${answeredQuestionViews.length} 题）`, `Show all (${answeredQuestionViews.length} questions)`)}
              collapseLabel={L("收起", "Collapse")}
            >
              <div className="divide-y divide-zinc-200/50">
                {answeredQuestionViews.map((view, idx) => (
                  <AnsweredOriginalQuestion
                    key={view.questionId}
                    view={view}
                    index={idx}
                    total={answeredQuestionViews.length}
                    isAssistant={isAssistant}
                  />
                ))}
              </div>
            </AskCardClamp>
          </div>
        </AskCardReveal>
      </section>
    );
  }

  const toggleOption = (question: AskUserQuestionItem, value: string) => {
    if (disabled || submitting) return;
    if (incompleteHint) setIncompleteHint(null);
    setDrafts(current => {
      const prev = current[question.id] ?? { selectedValues: [], otherSelected: false, otherText: '' };
      if (question.multi) {
        const exists = prev.selectedValues.includes(value);
        const nextValues = exists
          ? prev.selectedValues.filter(item => item !== value)
          : [...prev.selectedValues, value];
        return { ...current, [question.id]: { ...prev, selectedValues: nextValues } };
      }
      return {
        ...current,
        [question.id]: {
          ...prev,
          selectedValues: [value],
          otherSelected: false
        }
      };
    });
  };

  const toggleOther = (question: AskUserQuestionItem) => {
    if (disabled || submitting || !question.allowOther) return;
    if (incompleteHint) setIncompleteHint(null);
    setDrafts(current => {
      const prev = current[question.id] ?? { selectedValues: [], otherSelected: false, otherText: '' };
      if (question.multi) {
        return { ...current, [question.id]: { ...prev, otherSelected: !prev.otherSelected } };
      }
      const nextOther = !prev.otherSelected;
      return {
        ...current,
        [question.id]: {
          ...prev,
          selectedValues: nextOther ? [] : prev.selectedValues,
          otherSelected: nextOther
        }
      };
    });
  };

  const setOtherText = (question: AskUserQuestionItem, text: string) => {
    if (incompleteHint) setIncompleteHint(null);
    setDrafts(current => {
      const prev = current[question.id] ?? { selectedValues: [], otherSelected: true, otherText: '' };
      return {
        ...current,
        [question.id]: {
          ...prev,
          otherSelected: true,
          ...(question.multi ? {} : { selectedValues: [] }),
          otherText: text
        }
      };
    });
  };

  const handleSubmit = () => {
    if (disabled || submitting || !allAnswered || !onSubmit) return;
    if (incompleteHint) setIncompleteHint(null);
    setPendingAction('submit');
    void onSubmit(buildSubmittedAnswers(spec, drafts));
  };

  const handleSkip = () => {
    if (disabled || submitting || !onSkip) return;
    if (incompleteHint) setIncompleteHint(null);
    setPendingAction('skip');
    void onSkip();
  };

  const handleIncompleteEnter = (currentQuestionId: string) => {
    if (disabled || submitting || !onSubmit) return;
    const remaining = spec.questions.length - answeredCount;
    setIncompleteHint(formatAskIncompleteHint({ remaining, multiQuestion, locale }));
    if (multiQuestion) {
      const nextUnanswered = spec.questions.find(q => !isQuestionAnswered(q, drafts[q.id]));
      if (nextUnanswered && nextUnanswered.id !== currentQuestionId) {
        focusAskQuestionControl(sectionRef.current, nextUnanswered.id, 'data-ask-question');
      }
    }
  };

  const isInteractionDisabled = disabled || submitting;

  return (
    <section
      ref={sectionRef}
      aria-label={spec.title || L("需要你的确认", "Your Input Needed")}
      data-ask-card=""
      data-ask-card-id={spec.id}
      data-ask-card-state="pending"
      className="ui-timeline-item my-3 max-w-[78ch] select-text overflow-hidden rounded-2xl border border-zinc-200 bg-[rgb(var(--surface))] shadow-[0_2px_12px_rgba(24,24,27,0.04)]"
    >
      <header className="flex flex-wrap items-start gap-2.5 border-b border-zinc-200/80 bg-zinc-50/75 px-4 py-3">
        <span className="mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-xl border border-sky-200/80 bg-sky-50 text-sky-700">
          <MessageCircleQuestion size={15}/>
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="m-0 select-text text-[14px] font-semibold leading-5 text-zinc-900 [overflow-wrap:anywhere]">
              {spec.title || L("需要你的确认", "Your Input Needed")}
            </h3>
            <span className="ml-auto shrink-0 rounded-full border border-zinc-200 bg-white px-2 py-0.5 text-[11px] font-medium text-zinc-500">
              {multiQuestion ? L(`共 ${spec.questions.length} 题`, `${spec.questions.length} question(s)`) : spec.questions[0]?.multi ? L("多选", "Multi-select") : L("单选", "Single-select")}
            </span>
          </div>
          {spec.description && (
            <p className="mb-0 mt-1 select-text text-[12.5px] leading-5 text-zinc-500 [overflow-wrap:anywhere]">
              {spec.description}
            </p>
          )}
        </div>
      </header>

      <div className="divide-y divide-zinc-200/70">
        {spec.questions.map((question, qIndex) => {
          const draft = drafts[question.id] ?? { selectedValues: [], otherSelected: false, otherText: '' };
          const isOtherOnly = question.options.length === 0 && question.allowOther;

          return (
            <div key={question.id} data-ask-question={question.id} className="space-y-2.5 px-4 py-3.5">
              <div className="flex items-start gap-2">
                {multiQuestion && (
                  <span className="mt-0.5 inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-md bg-zinc-100 px-1 font-mono text-[11px] font-semibold text-zinc-600">
                    {qIndex + 1}
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="select-text text-[14px] font-medium leading-6 text-zinc-900 [overflow-wrap:anywhere]">
                      {question.prompt}
                    </span>
                    {multiQuestion && question.multi && (
                      <span className="shrink-0 rounded-full border border-sky-200 bg-sky-50 px-1.5 py-px text-[11px] font-medium text-sky-700">
                        
                        {L("多选", "Multi-select")}
                      </span>
                    )}
                  </div>
                </div>
              </div>

              {question.options.length > 0 && (
                <div
                  role={question.multi ? 'group' : 'radiogroup'}
                  aria-label={question.prompt}
                  className="space-y-2"
                >
                  {question.options.map(option => {
                    const selected = draft.selectedValues.includes(option.value);
                    return (
                      <div
                        key={option.value}
                        role={question.multi ? 'checkbox' : 'radio'}
                        aria-checked={selected}
                        aria-disabled={isInteractionDisabled || undefined}
                        tabIndex={isInteractionDisabled ? -1 : 0}
                        data-ask-option={option.value}
                        onClick={event => {
                          if (isInteractionDisabled) return;
                          if (!isPhoneShell && event.detail !== 0 && hasActiveTextSelection(event.currentTarget)) return;
                          toggleOption(question, option.value);
                        }}
                        onKeyDown={event => {
                          if (isInteractionDisabled || !isAskOptionActivationKey(event.key)) return;
                          event.preventDefault();
                          toggleOption(question, option.value);
                        }}
                        className={`flex w-full items-start gap-3 rounded-xl border text-left transition-colors focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-[rgb(var(--accent)/0.24)] ${
                          isPhoneShell ? 'min-h-[48px] select-none px-3.5 py-3' : 'select-text px-3.5 py-2.5'
                        } ${
                          isInteractionDisabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'
                        } ${
                          selected
                            ? 'border-sky-500/80 bg-sky-50/75 ring-1 ring-sky-500/20'
                            : 'border-zinc-200 bg-[rgb(var(--surface))] hover:border-zinc-300 hover:bg-zinc-50/80'
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className={`mt-0.5 grid shrink-0 select-none place-items-center border transition-colors ${
                            isPhoneShell ? 'h-[22px] w-[22px]' : 'h-[18px] w-[18px]'
                          } ${
                            question.multi ? 'rounded-[5px]' : 'rounded-full'
                          } ${
                            selected
                              ? 'border-sky-600 bg-sky-600 text-white'
                              : 'border-zinc-300 bg-white'
                          }`}
                        >
                          {selected && (
                            question.multi
                              ? <Check size={11} strokeWidth={3} className="ui-icon-pop"/>
                              : <span className="ui-icon-pop h-2 w-2 rounded-full bg-white"/>
                          )}
                        </span>
                        <span className="min-w-0 flex-1 select-text">
                          <span className="flex flex-wrap items-center gap-1.5">
                            <span className="select-text text-[13.5px] font-medium leading-5 text-zinc-900 [overflow-wrap:anywhere]">
                              {option.label}
                            </span>
                            {option.recommended && (
                              <span className="inline-flex shrink-0 select-none items-center gap-0.5 rounded-full border border-sky-200 bg-sky-50 px-1.5 py-px text-[11px] font-medium leading-4 text-sky-700">
                                <Sparkles size={10} className="shrink-0"/>
                                
                                {L("推荐", "Recommended")}
                              </span>
                            )}
                          </span>
                          {option.description && (
                            <span className="mt-0.5 block select-text text-[12.5px] leading-5 text-zinc-500 [overflow-wrap:anywhere]">
                              {option.description}
                            </span>
                          )}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}

              {question.allowOther && (
                <div>
                  {!isOtherOnly && (
                    <div
                      role={question.multi ? 'checkbox' : 'radio'}
                      aria-checked={draft.otherSelected}
                      aria-disabled={isInteractionDisabled || undefined}
                      tabIndex={isInteractionDisabled ? -1 : 0}
                      data-ask-other-toggle={question.id}
                      onClick={event => {
                        if (isInteractionDisabled) return;
                        if (!isPhoneShell && event.detail !== 0 && hasActiveTextSelection(event.currentTarget)) return;
                        toggleOther(question);
                      }}
                      onKeyDown={event => {
                        if (isInteractionDisabled || !isAskOptionActivationKey(event.key)) return;
                        event.preventDefault();
                        toggleOther(question);
                      }}
                      className={`flex w-full items-center gap-3 rounded-xl border text-left transition-colors focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-[rgb(var(--accent)/0.24)] ${
                        isPhoneShell ? 'min-h-[48px] select-none px-3.5 py-3' : 'select-text px-3.5 py-2.5'
                      } ${
                        isInteractionDisabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'
                      } ${
                        draft.otherSelected
                          ? 'border-sky-500/80 bg-sky-50/75 ring-1 ring-sky-500/20'
                          : 'border-dashed border-zinc-300 bg-zinc-50/50 hover:border-zinc-400 hover:bg-zinc-50'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`grid h-[18px] w-[18px] shrink-0 select-none place-items-center border transition-colors ${
                          question.multi ? 'rounded-[5px]' : 'rounded-full'
                        } ${
                          draft.otherSelected
                            ? 'border-sky-600 bg-sky-600 text-white'
                            : 'border-zinc-300 bg-white text-zinc-400'
                        }`}
                      >
                        {draft.otherSelected ? <Check size={11} strokeWidth={3} className="ui-icon-pop"/> : <PenLine size={10}/>}
                      </span>
                      <span className="min-w-0 flex-1 select-text text-[13.5px] font-medium text-zinc-700">
                        {question.multi ? L("其他 / 自定义补充", "Other / Custom note") : L("其他 / 自定义回答", "Other / Custom answer")}
                      </span>
                    </div>
                  )}
                  <Disclosure open={isOtherOnly || draft.otherSelected} unmountOnClose>
                    <div className={isOtherOnly ? '' : 'pt-2'}>
                      <textarea
                        rows={2}
                        data-ask-other-input={question.id}
                        disabled={disabled || submitting}
                        value={draft.otherText}
                        onChange={event => setOtherText(question, event.target.value)}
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
                              canSubmit: !disabled && !submitting && allAnswered && Boolean(onSubmit)
                            }
                          );
                          if (action.type === 'ignore') {
                            if (action.preventDefault) event.preventDefault();
                            return;
                          }
                          if (action.type === 'submit') {
                            event.preventDefault();
                            handleSubmit();
                            return;
                          }
                          if (action.type === 'incomplete') {
                            event.preventDefault();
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
                        className="ui-field w-full resize-y rounded-xl border border-zinc-200 bg-[rgb(var(--bg))] px-3 py-2 text-[13.5px] leading-5 text-zinc-900 placeholder:text-zinc-400 disabled:opacity-60"
                      />
                    </div>
                  </Disclosure>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {error && (
        <div
          role="alert"
          className="ui-status-banner-in flex items-start gap-2 border-t border-red-200 bg-red-50/75 px-4 py-2 text-[12px] leading-5 text-red-700"
        >
          <AlertTriangle size={13} className="mt-0.5 shrink-0"/>
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{error}</span>
        </div>
      )}

      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-200/80 bg-zinc-50/55 px-4 py-2.5">
        <span
          role={incompleteHint ? 'status' : undefined}
          aria-live={incompleteHint ? 'polite' : undefined}
          data-ask-incomplete-hint={incompleteHint ? '' : undefined}
          className={`min-w-0 text-[12px] ${incompleteHint ? 'font-medium text-amber-700 dark:text-amber-300' : 'text-zinc-500'}`}
        >
          {disabledReason
            ? disabledReason
            : incompleteHint
              ? incompleteHint
              : multiQuestion
                ? L(`已完成 ${answeredCount} / ${spec.questions.length} 题`, `Answered ${answeredCount} / ${spec.questions.length}`)
                : allAnswered
                  ? L("已选择，点击提交继续对话", "Selected — click submit to continue")
                  : L("请选择或填写后提交", "Select or type an answer to submit")}
        </span>
        <div className={isPhoneShell ? 'flex w-full items-center gap-2' : 'ml-auto flex shrink-0 flex-wrap items-center justify-end gap-2'}>
          {onSkip && (
            <button
              type="button"
              disabled={disabled || submitting}
              data-ask-skip=""
              onClick={handleSkip}
              className={`ui-press inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl border border-zinc-200 bg-[rgb(var(--surface))] font-medium text-zinc-600 transition-colors hover:border-zinc-300 hover:bg-zinc-100 hover:text-zinc-900 disabled:cursor-not-allowed disabled:opacity-45 ${isPhoneShell ? 'h-[46px] px-4 text-[15px]' : 'h-9 px-3 text-[13px]'}`}
            >
              {submitting && pendingAction === 'skip'
                ? <Spinner size={13} label={L("正在跳过", "Skipping")}/>
                : <SkipForward size={13.5} className="shrink-0"/>}
              <span>{submitting && pendingAction === 'skip' ? L("跳过中…", "Skipping…") : L("跳过", "Skip")}</span>
            </button>
          )}
          <button
            type="button"
            disabled={disabled || submitting || !allAnswered || !onSubmit}
            data-ask-submit=""
            onClick={handleSubmit}
            className={`ui-press inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl bg-zinc-900 font-medium text-white hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40 ${isPhoneShell ? 'h-[46px] flex-1 px-4 text-[15px]' : 'h-9 px-4 text-[13px]'}`}
          >
            {submitting && pendingAction !== 'skip'
              ? <Spinner size={13} label={L("正在提交", "Submitting")}/>
              : <Check size={14}/>}
            <span>{submitting && pendingAction !== 'skip' ? L("提交中…", "Submitting…") : L("提交回答", "Submit Answer")}</span>
          </button>
        </div>
      </footer>
    </section>
  );
});

/**
 * 回答轮次的专属视觉呈现（区别于普通用户气泡）：
 * 精致顶栏标示「已回复询问 / 小猫代答」+ 来源徽标（网页端 / 飞书 / 🐾 小猫代答），
 * 逐题成对展示当时的问题 Q 与回答 A。
 */
export const AskUserQuestionAnswerCard = memo(function AskUserQuestionAnswerCard({
  payload,
  timestamp
}: {
  payload: AskUserQuestionAnswerPayload;
  timestamp: string;
}) {
  const L = useBi();
  const multiQuestion = payload.answers.length > 1;
  const isAssistant = payload.source === 'assistant';
  const [listExpanded, setListExpanded] = useState(() => !shouldCollapseAskAnswerCard(payload));
  const hasNamedResponder = Boolean(payload.responderName?.trim() || payload.answeredBy?.trim());
  const headerHeading = isAssistant
    ? (hasNamedResponder ? L("小猫代答", "Kitten Reply") : L("已回复询问", "Question Answered"))
    : L("已回复询问", "Question Answered");
  return (
    <div
      data-ask-answer-card=""
      data-ask-answer-question-id={payload.questionId}
      data-ask-answer-source={payload.source}
      className="ui-user-send-time-row group/msg ui-timeline-item relative my-6 flex flex-col items-end"
    >
      <div
        className={`w-full max-w-[min(100%,560px)] select-text overflow-hidden rounded-2xl border bg-[rgb(var(--surface))] text-left ${
          isAssistant
            ? 'ui-kitten-card'
            : 'border-sky-200/90 shadow-[0_2px_12px_rgba(14,165,233,0.06)]'
        }`}
      >
        <div
          className={`flex flex-wrap items-center gap-2 border-b border-zinc-200/75 px-3.5 py-2 ${
            isAssistant ? 'ui-kitten-card-header' : 'bg-sky-50/65'
          }`}
        >
          <CheckCircle2 size={14} className={`shrink-0 ${isAssistant ? 'ui-kitten-accent-icon' : 'text-sky-600'}`}/>
          <span className="shrink-0 text-[12px] font-semibold text-zinc-900">{headerHeading}</span>
          {payload.title && (
            <span className="min-w-0 truncate text-[12px] text-zinc-500">· {payload.title}</span>
          )}
          <div className="ml-auto flex max-w-full shrink-0 items-center">
            <InteractionSourceBadge
              source={payload.source}
              actorName={payload.answeredBy}
              responderName={payload.responderName}
              dataAttr="ask"
            />
          </div>
        </div>

        <AskCardClamp
          collapsed={!listExpanded}
          onToggle={() => setListExpanded(current => !current)}
          expandLabel={L(`展开全部（共 ${payload.answers.length} 题）`, `Show all (${payload.answers.length} questions)`)}
          collapseLabel={L("收起", "Collapse")}
        >
          <div data-ask-answer-list="" className="divide-y divide-zinc-200/60 px-3.5 py-1">
            {payload.answers.map((item, idx) => {
              const hasSelected = item.selectedLabels.length > 0;
              const hasOther = Boolean(item.otherText?.trim());
              return (
                <div key={`${item.questionId}-${idx}`} className="space-y-2 py-2.5">
                  <div className="flex items-start gap-2">
                    <span className="mt-0.5 inline-flex h-[18px] min-w-[20px] shrink-0 items-center justify-center rounded-md bg-zinc-100 px-1 font-mono text-[10px] font-bold tracking-wide text-zinc-500">
                      {multiQuestion ? `Q${idx + 1}` : 'Q'}
                    </span>
                    <span className="min-w-0 flex-1 text-[13px] leading-5 text-zinc-600 [overflow-wrap:anywhere]">
                      {item.prompt}
                    </span>
                  </div>

                  <div className="flex items-start gap-2">
                    <span
                      className={`mt-0.5 inline-flex h-[18px] min-w-[20px] shrink-0 items-center justify-center rounded-md px-1 font-mono text-[10px] font-bold tracking-wide ${
                        isAssistant ? 'ui-kitten-a-badge' : 'bg-sky-100 text-sky-700'
                      }`}
                    >
                      A
                    </span>
                    <div className="min-w-0 flex-1 space-y-1.5">
                      {hasSelected && (
                        <div className="flex flex-wrap gap-1.5">
                          {item.selectedLabels.map((label, labelIdx) => (
                            <span
                              key={`${label}-${labelIdx}`}
                              className={`inline-flex max-w-full items-center gap-1 rounded-lg border px-2.5 py-0.5 text-[13px] font-medium leading-5 [overflow-wrap:anywhere] ${
                                isAssistant
                                  ? 'ui-kitten-chip'
                                  : 'border-sky-200/90 bg-sky-50/85 text-sky-900'
                              }`}
                            >
                              <Check size={12} className={`shrink-0 ${isAssistant ? 'ui-kitten-accent-icon' : 'text-sky-600'}`}/>
                              <span>{label}</span>
                            </span>
                          ))}
                        </div>
                      )}
                      {hasOther && (
                        <div className="rounded-lg border border-zinc-200/90 bg-zinc-50/90 px-2.5 py-1.5 text-[13px] leading-5 text-zinc-800 whitespace-pre-wrap [overflow-wrap:anywhere]">
                          {hasSelected && (
                            <span className="mr-1.5 inline-block rounded bg-zinc-200/80 px-1 py-px text-[10px] font-medium text-zinc-600">
                              {isAssistant ? L("代答理由", "Reason") : L("自定义", "Custom")}
                            </span>
                          )}
                          {item.otherText}
                        </div>
                      )}
                      {!hasSelected && !hasOther && (
                        <span className="text-[12.5px] text-zinc-400">{L("（未作答）", "(Unanswered)")}</span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </AskCardClamp>
      </div>

      <div className="ui-user-send-time-slot mt-1 flex max-w-[min(100%,560px)] items-center justify-end gap-2">
        <UserMessageTime timestamp={timestamp}/>
      </div>
    </div>
  );
});
