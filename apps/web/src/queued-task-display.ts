import {
  ASK_USER_QUESTION_ANSWER_ORIGIN,
  BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
  BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
  CONFIRM_ACTION_INTERACTION_ORIGIN,
  defaultOutputPluginRegistry,
  localizeOutputPluginDisplay,
  OUTPUT_PLUGIN_INTERACTION_ORIGIN_PREFIX,
  outputPluginInstanceKey,
  serializeAskUserQuestionAnswer,
  serializeConfirmActionInteraction,
  type AskUserQuestionAnswerItem,
  type AskUserQuestionAnswerPayload,
  type ConfirmActionDecision,
  type ConfirmActionInteractionPayload,
  type ConfirmActionRisk,
  type DeclarativeInteractionField,
  type DeclarativeOutputPluginInteractionPayload,
  type Locale,
  type OutputPluginMetadata,
  type OutputPluginRegistry
} from '@agent-dock/agent-dock-shared';
import type { DockEvent, Task } from './api';

export type QueuedTaskDisplayKind = 'prompt' | 'ask_user_question' | 'confirm_action' | 'output_plugin';
export type QueuedTaskDisplayTone = 'sky' | 'emerald' | 'zinc' | 'amber';

export interface QueuedTaskDisplay {
  kind: QueuedTaskDisplayKind;
  /** 是否为交互卡片响应任务（控制专属样式、图标与禁止文本编辑）。 */
  isInteraction: boolean;
  /** 是否允许退回输入框按纯文本草稿编辑。交互卡片任务一律不可退回文本编辑。 */
  editable: boolean;
  /** 紧凑语义标签（展示在队列行左侧，如「回答询问 / Answer」、「确认操作 / Confirm」）。 */
  badge?: string;
  /** 语义色调，驱动徽标与图标着色。 */
  tone?: QueuedTaskDisplayTone;
  /** 语义图标键，供 QueuedTasks 渲染对应 Lucide 图标。 */
  iconName?: string;
  /** 简洁单行摘要（不含裸 JSON 或长篇系统指令模板）。 */
  summary: string;
  /** 完整可读描述，用于 tooltip 与 aria-label。 */
  fullText: string;
}

const DEFAULT_CONFIRM_ACTION_LABELS = new Set([
  '确认执行',
  '确认',
  '取消',
  '取消操作',
  'Confirm',
  'Cancel',
  'Proceed',
  'Decline'
]);

function compactSingleLine(value: string | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim();
}

export function isInteractionOrigin(
  origin: string | null | undefined,
  registry: OutputPluginRegistry = defaultOutputPluginRegistry
): boolean {
  if (!origin) return false;
  if (origin === ASK_USER_QUESTION_ANSWER_ORIGIN || origin === CONFIRM_ACTION_INTERACTION_ORIGIN) {
    return true;
  }
  if (origin.startsWith(OUTPUT_PLUGIN_INTERACTION_ORIGIN_PREFIX)) {
    return true;
  }
  return Boolean(registry.getByInteractionOrigin(origin));
}

function describeAskUserQuestion(
  payload: AskUserQuestionAnswerPayload,
  locale: Locale
): QueuedTaskDisplay {
  const isEn = locale === 'en-US';
  const isAssistant = payload.source === 'assistant';
  const badge = isAssistant
    ? (isEn ? 'Kitten Reply' : '小猫代答')
    : (isEn ? 'Answer' : '回答询问');
  const title = compactSingleLine(payload.title);
  const answerSnippets = payload.answers
    .map(item => {
      const parts = [
        ...item.selectedLabels.map(compactSingleLine).filter(Boolean),
        ...(compactSingleLine(item.otherText) ? [compactSingleLine(item.otherText)] : [])
      ];
      return parts.join(isEn ? ', ' : '、');
    })
    .filter(Boolean);
  const answerText = answerSnippets.join(' / ');
  const summary = title && answerText
    ? `${title} · ${answerText}`
    : (answerText || title || (isEn ? 'Question card response' : '询问卡片回复'));
  const fullPrefix = isAssistant
    ? (isEn ? 'Kitten Reply' : '小猫代答')
    : (isEn ? 'Answer Question' : '回答询问');
  const fullText = `${fullPrefix}${isEn ? ': ' : '：'}${summary}`;
  return {
    kind: 'ask_user_question',
    isInteraction: true,
    editable: false,
    badge,
    tone: isAssistant ? 'amber' : 'sky',
    iconName: 'message-circle-question',
    summary,
    fullText
  };
}

function describeConfirmAction(
  payload: ConfirmActionInteractionPayload,
  locale: Locale
): QueuedTaskDisplay {
  const isEn = locale === 'en-US';
  const confirmed = payload.decision === 'confirm';
  const isAssistant = payload.source === 'assistant';
  const badge = isAssistant
    ? (confirmed ? (isEn ? 'Kitten Confirm' : '小猫代确认') : (isEn ? 'Kitten Cancel' : '小猫代取消'))
    : (confirmed ? (isEn ? 'Confirm' : '确认操作') : (isEn ? 'Cancel' : '取消操作'));
  const title = compactSingleLine(payload.title);
  const comment = compactSingleLine(payload.comment);
  const rawDecisionLabel = compactSingleLine(payload.decisionLabel);
  const customDecisionLabel = rawDecisionLabel && !DEFAULT_CONFIRM_ACTION_LABELS.has(rawDecisionLabel)
    ? rawDecisionLabel
    : '';

  const fallbackSummary = confirmed
    ? (isEn ? 'Proceed with action' : '确认执行该操作')
    : (isEn ? 'Cancel this action' : '取消该操作');

  const summary = title && comment
    ? `${title} · ${comment}`
    : title
      || (customDecisionLabel && comment ? `${customDecisionLabel} · ${comment}` : '')
      || comment
      || customDecisionLabel
      || fallbackSummary;

  const fullPrefix = isAssistant
    ? (confirmed ? (isEn ? 'Kitten Confirmed Action' : '小猫代确认操作') : (isEn ? 'Kitten Cancelled Action' : '小猫代取消操作'))
    : (confirmed ? (isEn ? 'Confirm Action' : '确认操作') : (isEn ? 'Cancel Action' : '取消操作'));
  const fullText = `${fullPrefix}${isEn ? ': ' : '：'}${summary}`;

  return {
    kind: 'confirm_action',
    isInteraction: true,
    editable: false,
    badge,
    tone: confirmed ? 'emerald' : 'zinc',
    iconName: confirmed ? 'shield-check' : 'shield-off',
    summary,
    fullText
  };
}

function describeDeclarativeInteraction(
  plugin: OutputPluginMetadata,
  payload: DeclarativeOutputPluginInteractionPayload,
  locale: Locale
): QueuedTaskDisplay {
  const isEn = locale === 'en-US';
  const isAssistant = payload.source === 'assistant';
  const localizedPlugin = localizeOutputPluginDisplay(plugin, locale);
  const badge = isAssistant
    ? (isEn ? 'Kitten Reply' : '小猫代答')
    : (compactSingleLine(localizedPlugin.name) || (isEn ? 'Card Action' : '交互卡片'));
  const title = compactSingleLine(payload.title);
  const details: string[] = [];
  const action = compactSingleLine(payload.actionLabel || payload.actionValue);
  if (action) details.push(action);
  for (const field of payload.fields ?? []) {
    const val = compactSingleLine(field.displayValue || field.value);
    const label = compactSingleLine(field.label);
    if (val) details.push(label ? `${label}: ${val}` : val);
  }
  const note = compactSingleLine(payload.note);
  if (note) details.push(note);
  const detailText = details.join(' / ');
  const summary = title && detailText
    ? `${title} · ${detailText}`
    : (detailText || title || (isEn ? 'Card action response' : '交互卡片响应'));
  const fullText = `${badge}${isEn ? ': ' : '：'}${summary}`;

  return {
    kind: 'output_plugin',
    isInteraction: true,
    editable: false,
    badge,
    tone: isAssistant ? 'amber' : 'sky',
    iconName: plugin.icon,
    summary,
    fullText
  };
}

/**
 * 将排队中的任务格式化为输入框队列条的展示模型：
 * - 普通用户消息保持原文本且可退回输入框编辑；
 * - AskUserQuestion / ConfirmAction / 声明式交互插件任务解析为简洁友好的双语标签 + 摘要，禁止文本编辑、绝不裸露 JSON。
 */
export function describeQueuedTask(
  task: Pick<Task, 'prompt' | 'origin'>,
  locale: Locale = 'zh-CN',
  registry: OutputPluginRegistry = defaultOutputPluginRegistry
): QueuedTaskDisplay {
  const parsed = registry.parseInteractionEvent(task.origin, task.prompt);
  if (parsed) {
    if (parsed.plugin.id === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID) {
      return describeAskUserQuestion(parsed.payload as AskUserQuestionAnswerPayload, locale);
    }
    if (parsed.plugin.id === BUILTIN_CONFIRM_ACTION_PLUGIN_ID) {
      return describeConfirmAction(parsed.payload as ConfirmActionInteractionPayload, locale);
    }
    return describeDeclarativeInteraction(
      parsed.plugin,
      parsed.payload as DeclarativeOutputPluginInteractionPayload,
      locale
    );
  }

  // 兜底：若 origin 明确属于交互卡片，但因本地插件尚未加载或内容畸形无法完整解析，
  // 仍绝不裸露原始 JSON，也不开放「退回输入框编辑」。
  if (isInteractionOrigin(task.origin, registry)) {
    const isEn = locale === 'en-US';
    const badge = task.origin === ASK_USER_QUESTION_ANSWER_ORIGIN
      ? (isEn ? 'Answer' : '回答询问')
      : task.origin === CONFIRM_ACTION_INTERACTION_ORIGIN
        ? (isEn ? 'Confirm' : '确认操作')
        : (isEn ? 'Card Action' : '交互卡片');
    const summary = isEn ? 'Interactive card response' : '交互卡片响应';
    return {
      kind: task.origin === ASK_USER_QUESTION_ANSWER_ORIGIN
        ? 'ask_user_question'
        : task.origin === CONFIRM_ACTION_INTERACTION_ORIGIN
          ? 'confirm_action'
          : 'output_plugin',
      isInteraction: true,
      editable: false,
      badge,
      tone: 'sky',
      iconName: task.origin === ASK_USER_QUESTION_ANSWER_ORIGIN
        ? 'message-circle-question'
        : task.origin === CONFIRM_ACTION_INTERACTION_ORIGIN
          ? 'shield-check'
          : 'puzzle',
      summary,
      fullText: `${badge}${isEn ? ': ' : '：'}${summary}`
    };
  }

  return {
    kind: 'prompt',
    isInteraction: false,
    editable: true,
    summary: task.prompt,
    fullText: task.prompt
  };
}

export interface OptimisticPluginInteraction {
  payload: unknown;
  taskId?: string;
}

export interface PersistedPluginInteraction {
  pluginId: string;
  instanceId: string;
  payload: unknown;
}

/**
 * 汇总当前会话所有已锁定（已提交、正在排队或已持久化跳过）的交互卡片映射（key = `pluginId:instanceId`）：
 * 1. 时间线中已开始/已完成轮次的交互回显事件；
 * 2. 仍在队列中等待执行（`status === 'queued'`）的交互任务（确保刷新页面或跨端/飞书提交时卡片持续锁定）；
 * 3. 服务端持久化的卡片交互终态（含不产生 task/气泡的「已跳过」状态，确保刷新与多端 SSE 实时同步）；
 * 4. 本页刚提交的乐观态（在对应任务取消/失败后由调用方按 taskId 精确清除，卡片平滑解锁无死锁）。
 */
export function collectPluginInteractions(params: {
  timeline: ReadonlyArray<Pick<DockEvent, 'type' | 'data'>>;
  tasks?: ReadonlyArray<Pick<Task, 'id' | 'status' | 'origin' | 'prompt'>>;
  persisted?: ReadonlyArray<PersistedPluginInteraction>;
  optimistic?: Readonly<Record<string, OptimisticPluginInteraction>>;
  registry?: OutputPluginRegistry;
}): Map<string, unknown> {
  const { timeline, tasks, persisted, optimistic, registry = defaultOutputPluginRegistry } = params;
  const map = new Map<string, unknown>();

  for (const event of timeline) {
    if (event.type !== 'text') continue;
    const parsed = registry.parseInteractionEvent(event.data.origin, event.data.text);
    if (parsed) {
      map.set(outputPluginInstanceKey(parsed.plugin.id, parsed.instanceId), parsed.payload);
    }
  }

  for (const task of tasks ?? []) {
    if (task.status !== 'queued') continue;
    const parsed = registry.parseInteractionEvent(task.origin, task.prompt);
    if (parsed) {
      const key = outputPluginInstanceKey(parsed.plugin.id, parsed.instanceId);
      if (!map.has(key)) map.set(key, parsed.payload);
    }
  }

  for (const record of persisted ?? []) {
    if (!record.pluginId || !record.instanceId) continue;
    const key = outputPluginInstanceKey(record.pluginId, record.instanceId);
    if (!map.has(key)) map.set(key, record.payload);
  }

  if (optimistic) {
    for (const [key, entry] of Object.entries(optimistic)) {
      if (!map.has(key)) map.set(key, entry.payload);
    }
  }

  return map;
}

/**
 * 比较两份交互卡片状态 Map 是否结构等价：流式输出每帧都会重建 `timeline`，
 * 若已作答卡片集合无变化则复用上一份 Map 引用，避免击穿所有历史 TimelineItem 的 React.memo。
 */
export function samePluginInteractionsMap(
  prev: ReadonlyMap<string, unknown>,
  next: ReadonlyMap<string, unknown>
): boolean {
  if (prev === next) return true;
  if (prev.size !== next.size) return false;
  if (prev.size === 0) return true;
  for (const [key, nextVal] of next) {
    if (!prev.has(key)) return false;
    const prevVal = prev.get(key);
    if (Object.is(prevVal, nextVal)) continue;
    try {
      if (JSON.stringify(prevVal) !== JSON.stringify(nextVal)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export interface OptimisticInteractionPreviewInput {
  plugin: OutputPluginMetadata;
  registry: OutputPluginRegistry;
  instanceId: string;
  title?: string;
  createdAt: string;
  input: {
    answers?: AskUserQuestionAnswerItem[];
    skip?: boolean;
    decision?: ConfirmActionDecision;
    decisionLabel?: string;
    risk?: ConfirmActionRisk;
    comment?: string;
    actionValue?: string;
    actionLabel?: string;
    fields?: DeclarativeInteractionField[];
    note?: string;
  };
}

export interface OptimisticInteractionPreview {
  prompt: string;
  origin: string;
  interactionKey: string;
  payload: unknown;
}

/**
 * 为会话忙碌时刚刚点击提交的交互卡片构造乐观排队载荷，
 * 使输入框队列条在请求发出瞬间即以友好摘要展示（无需等待网络往返或轮询），
 * 并通过 `interactionKey` 在 SSE 或 HTTP 响应抵达时精准去重衔接。
 */
export function buildOptimisticInteractionPreview(
  params: OptimisticInteractionPreviewInput
): OptimisticInteractionPreview | undefined {
  const { plugin, registry, instanceId, title, createdAt, input } = params;
  if (input.skip) return undefined;
  const trimmedTitle = title?.trim() || undefined;

  if (plugin.id === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID && input.answers?.length) {
    const payload: AskUserQuestionAnswerPayload = {
      version: 1,
      questionId: instanceId,
      ...(trimmedTitle ? { title: trimmedTitle } : {}),
      source: 'web',
      answeredAt: createdAt,
      answers: input.answers
    };
    return {
      prompt: serializeAskUserQuestionAnswer(payload),
      origin: ASK_USER_QUESTION_ANSWER_ORIGIN,
      interactionKey: `${ASK_USER_QUESTION_ANSWER_ORIGIN}:${instanceId}`,
      payload
    };
  }

  if (plugin.id === BUILTIN_CONFIRM_ACTION_PLUGIN_ID && input.decision) {
    const decisionLabel = input.decisionLabel?.trim()
      || (input.decision === 'confirm' ? '确认执行' : '取消');
    const comment = input.comment?.trim() || undefined;
    const payload: ConfirmActionInteractionPayload = {
      version: 1,
      pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
      actionId: instanceId,
      ...(trimmedTitle ? { title: trimmedTitle } : {}),
      ...(input.risk ? { risk: input.risk } : {}),
      decision: input.decision,
      decisionLabel,
      ...(comment ? { comment } : {}),
      source: 'web',
      decidedAt: createdAt
    };
    return {
      prompt: serializeConfirmActionInteraction(payload),
      origin: CONFIRM_ACTION_INTERACTION_ORIGIN,
      interactionKey: `${CONFIRM_ACTION_INTERACTION_ORIGIN}:${instanceId}`,
      payload
    };
  }

  const def = registry.get(plugin.id);
  if (def?.interactionOrigin && def.serializeInteraction) {
    const actionValue = input.actionValue?.trim() || undefined;
    const actionLabel = input.actionLabel?.trim() || actionValue;
    const note = input.note?.trim() || undefined;
    const fields = (input.fields ?? []).map(field => ({
      name: field.name.trim(),
      label: field.label.trim(),
      value: field.value.trim(),
      ...(field.displayValue?.trim() ? { displayValue: field.displayValue.trim() } : {})
    })).filter(field => Boolean(field.name && (field.value || field.displayValue)));
    const payload: DeclarativeOutputPluginInteractionPayload = {
      version: 1,
      pluginId: def.id,
      pluginName: def.name,
      instanceId,
      ...(trimmedTitle ? { title: trimmedTitle } : {}),
      source: 'web',
      actedAt: createdAt,
      ...(actionValue ? { actionValue } : {}),
      ...(actionLabel ? { actionLabel } : {}),
      fields,
      ...(note ? { note } : {})
    };
    return {
      prompt: def.serializeInteraction(payload),
      origin: def.interactionOrigin,
      interactionKey: `${def.interactionOrigin}:${instanceId}`,
      payload
    };
  }

  return undefined;
}
