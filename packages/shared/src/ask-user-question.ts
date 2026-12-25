import { z } from 'zod';
import {
  decodeXmlEntities,
  detectPendingStreamingXmlTag,
  extractTrailingXmlBlock,
  fnv1aHex,
  maskProtectedMarkdown,
  parseBooleanAttr,
  parseBooleanLike,
  parseJsonBodyCandidate,
  parseXmlAttributes
} from './output-plugins/xml-utils.js';

export { maskProtectedMarkdown };

export const ASK_USER_QUESTION_XML_TAG = 'agentdock-ask-user-question';
export const ASK_USER_QUESTION_ANSWER_ORIGIN = 'ask-user-question-answer';
export const ASK_USER_QUESTION_CONFIG_KEY = 'ask_user_question.config';

/** AskUserQuestion 引导提示词模式：`default` 保持克制基调，`strict` 为高触发率强引导模式（默认关闭）。 */
export const askUserQuestionPromptModes = ['default', 'strict'] as const;
export type AskUserQuestionPromptMode = (typeof askUserQuestionPromptModes)[number];
export const DEFAULT_ASK_USER_QUESTION_PROMPT_MODE: AskUserQuestionPromptMode = 'default';

/** 环境变量（主）：显式控制 AskUserQuestion 引导模式（`default` | `strict`，默认 `default`）。 */
export const ASK_USER_QUESTION_MODE_ENV_KEY = 'AGENTDOCK_ASK_USER_QUESTION_MODE';
/** 环境变量（布尔开关别名）：开启 AskUserQuestion 强引导模式（`true`/`1`/`yes`/`on` 生效，默认关闭）。 */
export const ASK_USER_QUESTION_STRICT_ENV_KEY = 'AGENTDOCK_ASK_USER_QUESTION_STRICT';

export type AskUserQuestionPromptModeEnvKey =
  | typeof ASK_USER_QUESTION_MODE_ENV_KEY
  | typeof ASK_USER_QUESTION_STRICT_ENV_KEY;

export type AskUserQuestionPromptModeSource = 'default' | 'env';

export interface ResolvedAskUserQuestionPromptMode {
  mode: AskUserQuestionPromptMode;
  source: AskUserQuestionPromptModeSource;
  envKey?: AskUserQuestionPromptModeEnvKey;
}

export interface AskUserQuestionPromptGuidanceOptions {
  /** 显式指定引导模式；缺省时若传入 `env` 则按环境开关解析，否则使用 `default`。 */
  mode?: AskUserQuestionPromptMode;
  /** 可选环境变量映射，便于调用方或配置层无副作用注入解析。 */
  env?: Record<string, string | undefined>;
}

export function isAskUserQuestionPromptMode(value: unknown): value is AskUserQuestionPromptMode {
  return value === 'default' || value === 'strict';
}

/** 解析 `AGENTDOCK_ASK_USER_QUESTION_MODE` 枚举值；空串或未知值返回 `undefined`。 */
export function parseAskUserQuestionPromptMode(value: string | null | undefined): AskUserQuestionPromptMode | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === 'default' || normalized === 'strict') return normalized;
  return undefined;
}

/** 解析 `AGENTDOCK_ASK_USER_QUESTION_STRICT` 布尔开关值（与 AgentDock 既有 env 布尔习惯保持一致）。 */
export function parseAskUserQuestionStrictEnvFlag(value: string | null | undefined): boolean | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no' || normalized === 'off') return false;
  return undefined;
}

function readRuntimeProcessEnv(): Record<string, string | undefined> | undefined {
  const maybeProcess = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return maybeProcess?.env;
}

/**
 * 集中解析 AskUserQuestion 提示词引导模式的环境变量开关（便于后续与统一 Env Registry 整合）：
 * 1. 优先读取 `AGENTDOCK_ASK_USER_QUESTION_MODE`（`default` | `strict`）；
 * 2. 未设置或不可识别时回退读取布尔开关 `AGENTDOCK_ASK_USER_QUESTION_STRICT`（`true`/`1`/`yes`/`on` -> `strict`）；
 * 3. 默认关闭强引导，返回 `default`。
 */
export function resolveAskUserQuestionPromptModeFromEnv(
  env?: Record<string, string | undefined>
): ResolvedAskUserQuestionPromptMode {
  const sourceEnv = env ?? readRuntimeProcessEnv();
  const explicitMode = parseAskUserQuestionPromptMode(sourceEnv?.[ASK_USER_QUESTION_MODE_ENV_KEY]);
  if (explicitMode !== undefined) {
    return {
      mode: explicitMode,
      source: 'env',
      envKey: ASK_USER_QUESTION_MODE_ENV_KEY
    };
  }
  const strictFlag = parseAskUserQuestionStrictEnvFlag(sourceEnv?.[ASK_USER_QUESTION_STRICT_ENV_KEY]);
  if (strictFlag !== undefined) {
    return {
      mode: strictFlag ? 'strict' : 'default',
      source: 'env',
      envKey: ASK_USER_QUESTION_STRICT_ENV_KEY
    };
  }
  return {
    mode: DEFAULT_ASK_USER_QUESTION_PROMPT_MODE,
    source: 'default'
  };
}

/** 便捷入口：直接返回当前生效的 AskUserQuestion 引导模式（默认 `default`）。 */
export function resolveAskUserQuestionPromptMode(
  env?: Record<string, string | undefined>
): AskUserQuestionPromptMode {
  return resolveAskUserQuestionPromptModeFromEnv(env).mode;
}

export const askUserQuestionConfigSchema = z.object({
  askUserQuestionXmlEnabled: z.boolean().default(true)
});

export interface AskUserQuestionConfig {
  askUserQuestionXmlEnabled: boolean;
}

export const DEFAULT_ASK_USER_QUESTION_CONFIG: AskUserQuestionConfig = {
  askUserQuestionXmlEnabled: true
};

/**
 * 统一解析当前会话的 AskUserQuestion XML 协议生效状态：
 * - `sessionOverride === true | false`：本会话显式覆写；
 * - `sessionOverride === null | undefined`：跟随全局默认开关。
 */
export function resolveAskUserQuestionEnabled(
  sessionOverride: boolean | null | undefined,
  globalDefault: boolean = DEFAULT_ASK_USER_QUESTION_CONFIG.askUserQuestionXmlEnabled
): boolean {
  if (typeof sessionOverride === 'boolean') return sessionOverride;
  return globalDefault;
}

export interface AskUserQuestionOption {
  value: string;
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface AskUserQuestionItem {
  id: string;
  prompt: string;
  multi: boolean;
  allowOther: boolean;
  otherPlaceholder?: string;
  options: AskUserQuestionOption[];
}

export interface AskUserQuestionSpec {
  id: string;
  title?: string;
  description?: string;
  questions: AskUserQuestionItem[];
}

export interface ExtractedAskUserQuestion {
  proseText: string;
  spec: AskUserQuestionSpec;
  rawXml: string;
  startIndex: number;
  endIndex: number;
}

export type StreamingAskUserQuestionSplit =
  | { kind: 'none'; proseText: string }
  | { kind: 'pending'; proseText: string; partialTitle?: string }
  | { kind: 'complete'; proseText: string; spec: AskUserQuestionSpec; rawXml: string };

export const askUserQuestionSources = ['web', 'lark', 'assistant'] as const;
export type AskUserQuestionSource = (typeof askUserQuestionSources)[number];

export const askUserQuestionStatuses = ['answered', 'skipped'] as const;
export type AskUserQuestionStatus = (typeof askUserQuestionStatuses)[number];

export const askUserQuestionAnswerItemSchema = z.object({
  questionId: z.string().min(1).max(120),
  prompt: z.string().min(1).max(2_000),
  selectedValues: z.array(z.string().max(400)).default([]),
  selectedLabels: z.array(z.string().max(400)).default([]),
  otherText: z.string().max(4_000).optional()
});

export type AskUserQuestionAnswerItem = z.infer<typeof askUserQuestionAnswerItemSchema>;

export const askUserQuestionAnswerPayloadSchema = z.object({
  version: z.literal(1),
  questionId: z.string().min(1).max(200),
  title: z.string().max(300).optional(),
  /** 交互终态：缺省或 `answered` 表示已作答并派发续跑；`skipped` 表示仅关闭卡片状态，绝不触发额外 Agent 轮次。 */
  status: z.enum(askUserQuestionStatuses).optional(),
  /** 便捷跳过标记（与 `status === 'skipped'` 等价）。 */
  skipped: z.boolean().optional(),
  source: z.enum(askUserQuestionSources),
  answeredBy: z.string().max(200).optional(),
  responderName: z.string().trim().max(200).optional(),
  responderSessionId: z.string().trim().max(200).optional(),
  answeredAt: z.string().min(1),
  answers: z.array(askUserQuestionAnswerItemSchema)
}).superRefine((value, ctx) => {
  const isSkipped = value.status === 'skipped' || value.skipped === true;
  if (isSkipped) {
    if (value.status === 'answered' && value.skipped === true) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['status'],
        message: 'status cannot be answered when skipped is true'
      });
    }
    return;
  }
  if (value.answers.length < 1) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['answers'],
      message: 'Array must contain at least 1 element(s)'
    });
  }
});

export type AskUserQuestionAnswerPayload = z.infer<typeof askUserQuestionAnswerPayloadSchema>;

/** 判断一条 AskUserQuestion 持久化响应记录是否属于「已跳过（仅关闭卡片，不触发额外轮次）」终态。 */
export function isAskUserQuestionSkipped(
  payload: Pick<AskUserQuestionAnswerPayload, 'status' | 'skipped'> | null | undefined
): boolean {
  return Boolean(payload && (payload.status === 'skipped' || payload.skipped === true));
}

const ASK_USER_QUESTION_XML_FORMAT_AND_RULES = `格式（必须位于回复最后，不要放进代码块）：
<${ASK_USER_QUESTION_XML_TAG} id="简短唯一ID" title="可选卡片标题">
  <question id="q1" multi="false" allow-other="true">
    <prompt>具体问题</prompt>
    <option value="opt_a" recommended="true" description="可选简短说明">选项文案</option>
    <option value="opt_b" description="可选简短说明">选项文案</option>
  </question>
</${ASK_USER_QUESTION_XML_TAG}>
规则：id/value 简短且唯一；支持 1~4 个 <question>，建议每题不超过 8 个 <option>；multi="true" 允许多选；allow-other="true" 允许自定义填写；单选最多标记 1 个 recommended="true"。标签必须成对完整闭合（例如 <prompt>…</prompt>），不要用 HTML 的 </p> 代替 </prompt>。输出该块后必须立即结束当前回合，不要再调用工具或追加正文。`;

function buildDefaultAskUserQuestionPromptGuidance(): string {
  return `[AgentDock 用户询问卡片协议]
仅在真正需要用户拍板、多选一、或确认关键偏好/参数才能继续时，才在你本轮回答的**最末尾**附带一个 \`<${ASK_USER_QUESTION_XML_TAG}>\` XML 块，避免仅用纯文本 1./2./3. 或 A/B/C 列表提问。
正文与边界：出卡时正文仅用 1~2 句简短交代已锁定的背景或阶段性结论，把 1~4 个具体问题与选项收敛进末尾卡片，不在正文中用纯文本重复罗列同一批问题，也不复述 XML 语法；纯闲聊、确定性单句问答、纯只读结论、纯通知或无需用户回复即可继续执行时绝不使用。
${ASK_USER_QUESTION_XML_FORMAT_AND_RULES}`;
}

function buildStrictAskUserQuestionPromptGuidance(): string {
  return `[AgentDock 用户询问卡片协议]
【强制规则】只要本轮需要向用户提问、澄清需求或确认决策，必须在本轮回答的**最末尾**输出一个 \`<${ASK_USER_QUESTION_XML_TAG}>\` XML 块，避免仅用纯文本 1./2./3. 或 A/B/C 列表提问。
适用场景：需求澄清与信息收集（含用户主动要求「问我几个问题 / 帮我梳理」）、事项分流与推进范围/深度选择、方案多选一/技术拍板/关键参数与偏好确认（推荐每题配 2~5 个快捷选项并开启 allow-other="true" 兼顾自由输入）。
正文与分工：正文仅用 1~2 句简短交代已锁定的背景或阶段性结论，把 1~4 个具体问题与选项完整收敛进末尾卡片，不在正文中用纯文本重复罗列同一批问题，也不复述 XML 语法。
不出卡边界：仅在纯闲聊、确定性单句问答、纯只读结论、纯通知或无需用户回复即可继续执行时不出卡。
${ASK_USER_QUESTION_XML_FORMAT_AND_RULES}`;
}

/**
 * 简明 XML 协议提示词：
 * - `default`（默认）：保持克制基调，同时吸收正文不重复列题、不出卡边界与输出后立即结束回合等低副作用约束；
 * - `strict`（可选强引导）：明确强制规则与高频出卡场景，提升多模型出卡触发率。
 * 保持无参调用向后兼容（默认返回 `default` 版）；调用点或配置层可显式传入 `mode` 或 `env`。
 */
export function buildAskUserQuestionPromptGuidance(options?: AskUserQuestionPromptGuidanceOptions): string {
  const mode = options?.mode && isAskUserQuestionPromptMode(options.mode)
    ? options.mode
    : options?.env
      ? resolveAskUserQuestionPromptMode(options.env)
      : DEFAULT_ASK_USER_QUESTION_PROMPT_MODE;
  return mode === 'strict'
    ? buildStrictAskUserQuestionPromptGuidance()
    : buildDefaultAskUserQuestionPromptGuidance();
}

/** 开关关闭后对已注入过协议的活跃会话下发的一次性短提醒。 */
export function buildAskUserQuestionDisabledNotice(): string {
  return `[AgentDock] 用户询问卡片协议已关闭，请不要再输出 <${ASK_USER_QUESTION_XML_TAG}> XML 块，直接用自然语言提问即可。`;
}

function readNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

interface RawOptionCandidate {
  value?: string;
  label?: string;
  description?: string;
  recommended?: boolean;
}

function normalizeAskUserQuestionOptions(
  rawOptions: ReadonlyArray<RawOptionCandidate>,
  multi: boolean
): AskUserQuestionOption[] {
  const options: AskUserQuestionOption[] = [];
  const seenValues = new Set<string>();
  let seenRecommended = false;

  for (const raw of rawOptions) {
    const label = raw.label?.trim() ?? '';
    const rawValue = (raw.value ?? label).trim();
    if (!label && !rawValue) continue;
    const resolvedLabel = label || rawValue;
    let value = rawValue || resolvedLabel;
    if (seenValues.has(value)) {
      let suffix = 2;
      while (seenValues.has(`${value}_${suffix}`)) suffix++;
      value = `${value}_${suffix}`;
    }
    seenValues.add(value);
    const description = raw.description?.trim() || undefined;
    let recommended = Boolean(raw.recommended);
    if (!multi && recommended) {
      if (seenRecommended) recommended = false;
      else seenRecommended = true;
    }
    options.push({
      value,
      label: resolvedLabel,
      ...(description ? { description } : {}),
      ...(recommended ? { recommended: true } : {})
    });
  }

  return options;
}

function parseQuestionBlock(attrsRaw: string, bodyRaw: string, index: number): AskUserQuestionItem | null {
  const attrs = parseXmlAttributes(attrsRaw);
  // 容错：模型偶尔会把 <prompt> 用 </p> 闭合（HTML 习惯），严格按 XML 解析会导致整个
  // 询问卡被静默丢弃、原始 XML 泄漏到终态卡片正文。这里同时接受 </prompt> 与 </p>。
  const promptMatch = /<prompt\b[^>]*>([\s\S]*?)<\/(?:prompt|p)\s*>/i.exec(bodyRaw);
  const prompt = decodeXmlEntities(promptMatch?.[1] ?? '').trim()
    || attrs.prompt?.trim()
    || attrs.question?.trim()
    || '';
  if (!prompt) return null;

  const multi = parseBooleanAttr(attrs.multi, false);
  const allowOther = parseBooleanAttr(attrs['allow-other'] ?? attrs.allowOther, true);
  const otherPlaceholder = (attrs['other-placeholder'] ?? attrs.otherPlaceholder)?.trim() || undefined;
  const id = attrs.id?.trim() || `q${index + 1}`;

  const rawOptions: RawOptionCandidate[] = [];
  const optionPattern = /<option\b([^>]*?)(?:\/>|>([\s\S]*?)<\/option>)/gi;
  let optMatch: RegExpExecArray | null;

  while ((optMatch = optionPattern.exec(bodyRaw)) !== null) {
    const optAttrs = parseXmlAttributes(optMatch[1] ?? '');
    const bodyLabel = decodeXmlEntities(optMatch[2] ?? '').trim();
    const label = bodyLabel || optAttrs.label?.trim() || '';
    const rawValue = (optAttrs.value ?? optAttrs.key ?? optAttrs.id ?? label).trim();
    rawOptions.push({
      value: rawValue,
      label,
      description: optAttrs.description?.trim() || undefined,
      recommended: parseBooleanAttr(optAttrs.recommended, false)
    });
  }

  const options = normalizeAskUserQuestionOptions(rawOptions, multi);
  if (!options.length && !allowOther) return null;

  return {
    id,
    prompt,
    multi,
    allowOther,
    ...(otherPlaceholder ? { otherPlaceholder } : {}),
    options
  };
}

function parseAskUserQuestionJsonSpec(
  rootAttrs: Record<string, string>,
  json: Record<string, unknown>,
  rawXml: string
): AskUserQuestionSpec | null {
  const title = readNonEmptyString(json.title, rootAttrs.title);
  const description = readNonEmptyString(json.description, json.desc, json.summary, rootAttrs.description);

  let rawQuestionEntries: unknown[] = [];
  if (Array.isArray(json.questions)) {
    rawQuestionEntries = json.questions;
  } else if (Array.isArray(json.items)) {
    rawQuestionEntries = json.items;
  } else if (
    readNonEmptyString(json.prompt, json.question)
    && (Array.isArray(json.options) || Array.isArray(json.choices) || parseBooleanLike(json.allowOther ?? json.allow_other ?? json['allow-other'], false))
  ) {
    rawQuestionEntries = [json];
  }

  const questions: AskUserQuestionItem[] = [];
  const seenQuestionIds = new Set<string>();
  let idx = 0;

  for (const entry of rawQuestionEntries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const prompt = readNonEmptyString(rec.prompt, rec.question, rec.title, rec.text, rec.label);
    if (!prompt) continue;

    const multi = parseBooleanLike(
      rec.multi ?? rec.multiple ?? rec.multiSelect ?? rec.multi_select,
      false
    ) || (typeof rec.type === 'string' && /^(?:multi|multiple|checkbox|multi[-_]?select)$/i.test(rec.type.trim()));
    const allowOther = parseBooleanLike(rec.allowOther ?? rec.allow_other ?? rec['allow-other'], true);
    const otherPlaceholder = readNonEmptyString(
      rec.otherPlaceholder,
      rec.other_placeholder,
      rec['other-placeholder']
    );

    const rawOptionEntries = Array.isArray(rec.options)
      ? rec.options
      : Array.isArray(rec.choices)
        ? rec.choices
        : [];
    const rawOptions: RawOptionCandidate[] = [];
    for (const optEntry of rawOptionEntries) {
      if (typeof optEntry === 'string') {
        const trimmed = optEntry.trim();
        if (trimmed) rawOptions.push({ value: trimmed, label: trimmed });
        continue;
      }
      if (!optEntry || typeof optEntry !== 'object' || Array.isArray(optEntry)) continue;
      const opt = optEntry as Record<string, unknown>;
      const label = readNonEmptyString(opt.label, opt.text, opt.title, opt.name);
      const value = readNonEmptyString(opt.value, opt.id, opt.key, label);
      const optDesc = readNonEmptyString(opt.description, opt.desc, opt.detail);
      const recommended = parseBooleanLike(opt.recommended ?? opt.isRecommended ?? opt.is_recommended, false);
      rawOptions.push({ value, label, description: optDesc, recommended });
    }

    const options = normalizeAskUserQuestionOptions(rawOptions, multi);
    if (!options.length && !allowOther) continue;

    let uniqueId = readNonEmptyString(rec.id, rec.key, rec.name) ?? `q${idx + 1}`;
    if (seenQuestionIds.has(uniqueId)) {
      let suffix = 2;
      while (seenQuestionIds.has(`${uniqueId}_${suffix}`)) suffix++;
      uniqueId = `${uniqueId}_${suffix}`;
    }
    seenQuestionIds.add(uniqueId);
    questions.push({
      id: uniqueId,
      prompt,
      multi,
      allowOther,
      ...(otherPlaceholder ? { otherPlaceholder } : {}),
      options
    });
    idx++;
  }

  if (!questions.length) return null;

  const id = readNonEmptyString(json.id, json.questionId, json.question_id, rootAttrs.id)
    ?? `ask_${fnv1aHex(rawXml.trim())}`;
  return {
    id,
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    questions
  };
}

function parseAskUserQuestionSpec(
  rootAttrs: Record<string, string>,
  inner: string,
  rawXml: string
): AskUserQuestionSpec | null {
  // 先剔除 <question>...</question> 再找顶层 <description>，避免误匹配问题内部标签。
  const withoutQuestions = inner.replace(/<question\b[^>]*>[\s\S]*?<\/question>/gi, '');
  const descMatch = /<description\b[^>]*>([\s\S]*?)<\/description>/i.exec(withoutQuestions);
  const description = (descMatch ? decodeXmlEntities(descMatch[1] ?? '').trim() : '')
    || rootAttrs.description?.trim()
    || undefined;
  const title = rootAttrs.title?.trim() || undefined;

  const questions: AskUserQuestionItem[] = [];
  const seenQuestionIds = new Set<string>();
  const questionPattern = /<question\b([^>]*)>([\s\S]*?)<\/question>/gi;
  let qMatch: RegExpExecArray | null;
  let idx = 0;
  while ((qMatch = questionPattern.exec(inner)) !== null) {
    const item = parseQuestionBlock(qMatch[1] ?? '', qMatch[2] ?? '', idx);
    if (item) {
      let uniqueId = item.id;
      if (seenQuestionIds.has(uniqueId)) {
        let suffix = 2;
        while (seenQuestionIds.has(`${uniqueId}_${suffix}`)) suffix++;
        uniqueId = `${uniqueId}_${suffix}`;
      }
      seenQuestionIds.add(uniqueId);
      questions.push({ ...item, id: uniqueId });
      idx++;
    }
  }

  if (!questions.length) {
    // 容错回退：长会话上下文压缩后模型可能把 JSON 载荷包在 <agentdock-ask-user-question> 标签内
    const jsonBody = parseJsonBodyCandidate(inner);
    if (jsonBody) {
      return parseAskUserQuestionJsonSpec(rootAttrs, jsonBody, rawXml);
    }
    return null;
  }

  const id = rootAttrs.id?.trim() || `ask_${fnv1aHex(rawXml.trim())}`;
  return {
    id,
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    questions
  };
}

/**
 * 严格提取助手最终输出**末尾**的完整 `<agentdock-ask-user-question>` XML 块。
 *
 * - 自动忽略 Markdown 围栏代码块（``` / ~~~）与行内代码（`...`）中的示例 XML；
 * - 闭合标签后仅允许空白字符，正文中段讨论不会误触发；
 * - 解析失败或缺少有效题目/选项时返回 null。
 */
export function extractTrailingAskUserQuestion(
  text: string | null | undefined,
  precomputedMasked?: string
): ExtractedAskUserQuestion | null {
  const block = extractTrailingXmlBlock(text, ASK_USER_QUESTION_XML_TAG, precomputedMasked);
  if (!block) return null;
  const spec = parseAskUserQuestionSpec(block.rootAttrs, block.innerXml, block.rawXml);
  if (!spec) return null;
  return {
    proseText: block.proseText,
    spec,
    rawXml: block.rawXml,
    startIndex: block.startIndex,
    endIndex: block.endIndex
  };
}

/**
 * 流式/终态通用拆分器：
 * - 末尾已有完整有效 XML 块 → `kind: 'complete'`
 * - 流式输出中末尾出现未闭合 `<agentdock-ask-user-question` 或其前缀（如 `<agentd...`）→ `kind: 'pending'`
 * - 其他情况（含代码块内示例 XML）→ `kind: 'none'`
 */
export function splitStreamingAskUserQuestion(
  text: string | null | undefined,
  streaming: boolean,
  precomputedMasked?: string
): StreamingAskUserQuestionSplit {
  if (!text) return { kind: 'none', proseText: '' };

  const extracted = extractTrailingAskUserQuestion(text, precomputedMasked);
  if (extracted) {
    return {
      kind: 'complete',
      proseText: extracted.proseText,
      spec: extracted.spec,
      rawXml: extracted.rawXml
    };
  }

  if (!streaming) return { kind: 'none', proseText: text };

  const pending = detectPendingStreamingXmlTag(text, ASK_USER_QUESTION_XML_TAG, precomputedMasked);
  if (pending) {
    return {
      kind: 'pending',
      proseText: pending.proseText,
      ...(pending.partialTitle ? { partialTitle: pending.partialTitle } : {})
    };
  }

  return { kind: 'none', proseText: text };
}

export function serializeAskUserQuestionAnswer(payload: AskUserQuestionAnswerPayload): string {
  return JSON.stringify(payload);
}

export function parseAskUserQuestionAnswer(raw: string | null | undefined): AskUserQuestionAnswerPayload | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    const result = askUserQuestionAnswerPayloadSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

export function formatAskUserQuestionAnswerForAgent(payload: AskUserQuestionAnswerPayload): string {
  const isAssistant = payload.source === 'assistant';
  const responder = payload.responderName?.trim() || payload.answeredBy?.trim();
  const sourceLabel = isAssistant ? '小猫代答' : payload.source === 'lark' ? '飞书' : '网页端';
  const actorSuffix = responder ? ` · ${responder}` : '';
  const titlePart = payload.title?.trim() ? `「${payload.title.trim()}」` : '';
  const lines: string[] = [
    isAssistant
      ? `主会话小猫${responder ? `（${responder}）` : ''}已代用户回答你刚才的询问${titlePart}（来源：${sourceLabel}${actorSuffix}）：`
      : `用户已回答你刚才的询问${titlePart}（来源：${sourceLabel}${actorSuffix}）：`
  ];

  payload.answers.forEach((item, index) => {
    const selectedDisplay = item.selectedLabels.map((label, idx) => {
      const value = item.selectedValues[idx];
      return value && value !== label ? `${label} (${value})` : label;
    });
    const parts: string[] = [];
    if (selectedDisplay.length) parts.push(selectedDisplay.join('、'));
    if (item.otherText?.trim()) {
      parts.push(selectedDisplay.length ? `自定义补充：${item.otherText.trim()}` : item.otherText.trim());
    }
    const answerText = parts.length ? parts.join('；') : '（未作答）';
    lines.push('');
    lines.push(`${index + 1}. 问题：${item.prompt}`);
    lines.push(`   回答：${answerText}`);
  });

  lines.push('');
  lines.push(
    isAssistant
      ? '请基于以上主会话代答的明确结论继续执行下一步。'
      : '请基于以上用户的明确选择继续执行下一步。'
  );
  return lines.join('\n');
}

export function summarizeAskUserQuestionAnswer(payload: AskUserQuestionAnswerPayload): string {
  if (isAskUserQuestionSkipped(payload)) {
    return payload.title?.trim() ? `已跳过「${payload.title.trim()}」` : '已跳过询问';
  }
  const snippets = payload.answers.map(item => {
    const parts = [
      ...item.selectedLabels,
      ...(item.otherText?.trim() ? [item.otherText.trim()] : [])
    ].filter(Boolean);
    return parts.join('、');
  }).filter(Boolean);
  const joined = snippets.join(' / ');
  const prefix = payload.source === 'assistant'
    ? (payload.title?.trim() ? `小猫已代答「${payload.title.trim()}」` : '小猫已代答询问')
    : (payload.title?.trim() ? `已回复「${payload.title.trim()}」` : '已回复询问');
  if (!joined) return prefix;
  const full = `${prefix}：${joined}`;
  return full.length > 80 ? `${full.slice(0, 79)}…` : full;
}

/** 供时间线搜索（Cmd+F）提取可见问答文本，避免命中底层 JSON 字段名或裸 XML 标签。 */
export function extractAskUserQuestionSearchText(spec: AskUserQuestionSpec): string {
  const parts: string[] = [];
  if (spec.title) parts.push(spec.title);
  if (spec.description) parts.push(spec.description);
  for (const question of spec.questions) {
    parts.push(question.prompt);
    for (const option of question.options) {
      parts.push(option.label);
      if (option.description) parts.push(option.description);
    }
  }
  return parts.join('\n');
}

export function extractAskUserQuestionAnswerSearchText(payload: AskUserQuestionAnswerPayload): string {
  const skipped = isAskUserQuestionSkipped(payload);
  const parts: string[] = [
    skipped ? '已跳过' : (payload.source === 'assistant' ? '小猫代答' : '已回复询问'),
    payload.source === 'assistant' ? '小猫代答' : payload.source === 'lark' ? '飞书' : '网页端'
  ];
  if (skipped) parts.push('Skipped');
  if (payload.title) parts.push(payload.title);
  if (payload.responderName) parts.push(payload.responderName, `${payload.responderName}代答`);
  if (payload.answeredBy && payload.answeredBy !== payload.responderName) parts.push(payload.answeredBy);
  for (const item of payload.answers) {
    parts.push(item.prompt);
    for (const label of item.selectedLabels) parts.push(label);
    if (item.otherText) parts.push(item.otherText);
  }
  return parts.join('\n');
}
