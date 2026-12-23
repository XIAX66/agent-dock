/** 会话列表标题的最大字符数（按 JS code unit 计，足够中文场景）。 */
export const SESSION_TITLE_MAX_CHARS = 120;

/**
 * 飞书替身会话历史短前缀标记（兼容旧导出；#147 起标题主体不再拼前置固定标签，
 * 来源标识改由列表尾标胶囊承载，让核心内容始终排在最前面）。
 */
export const LARK_AVATAR_TITLE_PREFIX = '[AI替身]';

/** 可识别并从标题开头剥离的固定式来源/类型前缀种类。 */
export type FixedSessionTitlePrefixKind =
  | 'lark-avatar'
  | 'lark-group'
  | 'lark-dm'
  | 'lark'
  | 'schedule'
  | 'alert'
  | 'reaction'
  | 'side-chat';

const LEADING_FIXED_TITLE_PREFIX_PATTERNS: ReadonlyArray<{ kind: FixedSessionTitlePrefixKind; pattern: RegExp }> = [
  { kind: 'lark-avatar', pattern: /^(?:\[(?:AI\s*替身|飞书替身|Lark\s+Avatar)\]|【(?:AI\s*替身|飞书替身)】|(?:AI\s*替身|飞书替身)[：:])\s*/i },
  { kind: 'lark-group', pattern: /^(?:\[(?:飞书群聊?|Lark\s+Group)\]|【飞书群聊?】|飞书群聊?[：:])\s*/i },
  { kind: 'lark-dm', pattern: /^(?:\[(?:飞书私聊|Lark\s+DM)\]|【飞书私聊】|飞书私聊[：:])\s*/i },
  { kind: 'alert', pattern: /^(?:\[(?:飞书告警|正则告警|告警|Lark\s+Alert|Alert)\]|【(?:飞书告警|正则告警|告警)】|(?:飞书告警|正则告警|告警)[：:])\s*/i },
  { kind: 'lark', pattern: /^(?:\[(?:飞书机器人|飞书|Lark)\]|【(?:飞书机器人|飞书)】)\s*/i },
  { kind: 'schedule', pattern: /^(?:\[(?:定时任务|定时|Scheduled|Schedule)\]|【(?:定时任务|定时)】|定时任务[：:])\s*/i },
  { kind: 'reaction', pattern: /^(?:\[(?:表情触发|飞书表情|表情|Lark\s+Reaction|Reaction)\]|【(?:表情触发|飞书表情)】|表情触发[：:])\s*/i },
  { kind: 'side-chat', pattern: /^(?:\[(?:侧边会话|侧聊|Side\s+Chat|Side\s+Session)\]|【(?:侧边会话|侧聊)】|(?:侧边会话|侧聊)[：:])\s*/i }
];

/**
 * 剥离标题开头可能存在的固定式来源/类型前缀（如 `[AI替身]`、`[飞书群]`、`[飞书私聊]`、
 * `[定时]`、`[告警]`、`[表情触发]`、`[侧聊]`、`侧聊：` 等），仅保留核心主题内容；
 * 同时返回命中的首个固定前缀种类，便于 UI 作为弱化尾标补展示。
 * 绝不误伤普通业务前缀（如 `[bug]`、`[AgentDock]`、`【P0告警】`）。
 */
export function stripLeadingFixedTitlePrefix(
  value: string | null | undefined
): { title: string; prefixKind?: FixedSessionTitlePrefixKind } {
  let text = (value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return { title: '' };
  let firstKind: FixedSessionTitlePrefixKind | undefined;
  for (let iter = 0; iter < 4 && text; iter += 1) {
    let matched = false;
    for (const entry of LEADING_FIXED_TITLE_PREFIX_PATTERNS) {
      const m = entry.pattern.exec(text);
      if (m) {
        if (!firstKind) firstKind = entry.kind;
        text = text.slice(m[0].length).trimStart();
        matched = true;
        break;
      }
    }
    if (!matched) break;
  }
  return firstKind ? { title: text, prefixKind: firstKind } : { title: text };
}

/**
 * 把一段文本压成一行标题：
 * 折叠所有连续空白（含换行）为单个空格、去首尾空白、超长截断加省略号；空输入返回空串。
 */
export function summarizeSessionTitle(prompt: string | null | undefined, maxChars = SESSION_TITLE_MAX_CHARS): string {
  const flat = (prompt ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  return flat.length > maxChars ? `${flat.slice(0, maxChars)}…` : flat;
}

/**
 * 已知控制/协议 XML 标签名（只匹配 AgentDock 自身与常见 Agent 运行时的系统信封，
 * 不碰普通用户输入里的 HTML/JSX 标签如 `<div>` / `<Button>`）。
 */
const CONTROL_XML_TAG_NAMES =
  '(?:agentdock-[a-z][a-z0-9-]*|system-reminder|environment_context|user_instructions|instructions|permissions\\s+instructions|collaboration_mode|turn_aborted|local-command-caveat|command-name|command-message|command-args|local-command-stdout|previous-conversation-summary)';

const LEADING_CONTROL_XML_RE = new RegExp(`^<(${CONTROL_XML_TAG_NAMES})(?=[\\s>])[\\s\\S]*?<\\/\\1>\\s*`, 'i');
const LEADING_UNCLOSED_CONTROL_XML_RE = new RegExp(`^<${CONTROL_XML_TAG_NAMES}(?=[\\s>/]|$)`, 'i');

/** 定时任务首行头（如 `[AgentDock 定时任务 sch_1 · 巡检 · 第 1 次触发]\n实际任务内容`）。 */
const LEADING_SCHEDULE_HEADER_RE = /^\[AgentDock\s+定时任务[^\]]*\]\s*/i;

/** 已知 AgentDock 方括号控制/协议块标签关键词（覆盖完整与截断前缀）。 */
const AGENTDOCK_ENVELOPE_KINDS =
  '用户询问卡片协议|操作确认卡片协议|交互插件协议|交互卡片提醒|群工具提醒|凭证保密(?:要求|提醒)|富文本排版块指引|飞书会话工具|机器人身份|飞书回复方式|静默回复模式|预注入\\s*Prompt|飞书当前消息|安全策略|定时任务|会话上下文衔接|系统断点续跑指令|阅读模式引用规范|空消息兜底|飞书附件处理结果|强约束';

/** 已知方括号协议/系统指令区块的首行标题（与 output-plugins / bubble-injection / lark / lark-avatar / task-recovery 标记对齐）。 */
const LEADING_AGENTDOCK_BRACKET_RE = /^\[AgentDock(?:\s+[^\]\n]*)?\]/i;
const LEADING_AGENTDOCK_ENVELOPE_HEAD_RE = new RegExp(
  `^\\[AgentDock\\s+(?:${AGENTDOCK_ENVELOPE_KINDS})(?:\\s|\\]|：|:|·|…|$)`,
  'i'
);

/** 已知上下文方括号标题关键词（覆盖飞书会话、飞书替身、表情触发与通用系统上下文）。 */
const KNOWN_CONTEXT_LABELS =
  '当前飞书会话|飞书聊天上下文|飞书会话|聊天上下文|飞书群工具说明|AI替身|回复要求|路由说明|机器人身份|系统指令|系统提示|系统上下文|最近聊天记录|session\\s+protocol(?:\\s+block)?|protocol\\s+block|system\\s+(?:prompt|instructions?|context|protocol)|control\\s+block|agent\\s+instructions?';

const LEADING_KNOWN_CONTEXT_BRACKET_RE = new RegExp(`^\\[(?:${KNOWN_CONTEXT_LABELS})\\]\\s*(?:\\n|$)`, 'i');
const LEADING_KNOWN_CONTEXT_HEAD_RE = new RegExp(`^\\[(?:${KNOWN_CONTEXT_LABELS})\\]`, 'i');

/** 飞书元信息字段特征（用于识别单行扁平化/截断后的 `[当前飞书会话]` / `[AI替身]` 信封）。 */
const FEISHU_META_FIELD_RE = /(?:名称[：:]|类型[：:]|Chat\s*ID[：:]|你的身份[：:]|唤醒指令[：:]|执行配置[：:]|说明[：:]|飞书聊天上下文|回复要求|【强制规则】)/i;
const FEISHU_META_INLINE_RE = /(?:Chat\s*ID[：:]\s*oc_[\w-]+|(?:名称[：:]|类型[：:]).*Chat\s*ID[：:]|Chat\s*ID[：:].*(?:名称[：:]|类型[：:]))/i;

/** 飞书表情触发 prompt 的引导语（`buildReactionPrompt` 生成）。 */
const LEADING_REACTION_PROMPT_RE = /^用户在飞书消息上添加了「[^」]+」表情/;
const REACTION_TARGET_MARKER = '← 表情触发目标';

/** 单行即完整的系统提醒/停用提示/截断协议头（即使后面没有真实用户输入也不应成为会话标题）。 */
const SINGLE_LINE_CONTROL_NOTICE_RE = new RegExp(
  `^(?:\\[AgentDock\\s+(?:${AGENTDOCK_ENVELOPE_KINDS})|\\[AgentDock\\][^\\n]*(?:协议已关闭|插件（metrics \\/ steps）已关闭|已关闭，请不要再输出|群工具完整用法|本地 Web 控制台访问令牌是机密|请在回复最末尾直接附带对应原生 XML 块|ACPX 按轮次收口|【强制规则】))`,
  'i'
);

/** 控制块之后的显式用户消息小标题（仅在前面已剥离过控制块时移除）。 */
const LEADING_USER_WRAPPER_LABEL_RE = /^\[(?:当前用户消息|用户请求|user\s+request|current\s+user\s+message)\]\s*\n+/i;
const STANDALONE_USER_WRAPPER_LINE_RE = /^\[(?:当前用户消息|用户请求|user\s+request|current\s+user\s+message)\]\s*$/i;
const LEADING_USER_WRAPPER_INLINE_RE = /^\[(?:当前用户消息|用户请求|user\s+request|current\s+user\s+message)\]/i;

const RECOVERY_ORIGINAL_MARKER = '【中断前的原始请求】';
const CONTEXT_BRIDGE_CLOSE_TAG = '</previous-conversation-summary>';

/** 剥离重复的前置 `[AI替身]` 标签，避免拼接出 `[AI替身] [AI替身] 内容`。 */
const LEADING_LARK_AVATAR_TAG_RE = /^\[AI替身\]\s*/i;

/**
 * 查找方括号控制块的结束位置：逐行扫描并跳过围栏代码块与 `<agentdock-*>` XML 块，
 * 直到遇到块外的第一个空行；返回空行之后的正文起始偏移（若整段直到文末都没有空行则返回 `null`）。
 */
function findBracketBlockSplitOffset(text: string): number | null {
  const lines = text.split('\n');
  let offset = 0;
  let inFence = false;
  let openAgentDockTag: string | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    const nextOffset = offset + line.length + (i < lines.length - 1 ? 1 : 0);

    if (trimmed.startsWith('```')) {
      inFence = !inFence;
    } else if (!inFence) {
      if (openAgentDockTag) {
        if (new RegExp(`</${openAgentDockTag}\\s*>`, 'i').test(trimmed)) {
          openAgentDockTag = null;
        }
      } else {
        const openMatch = /^<(agentdock-[a-z][a-z0-9-]*)(?=[\s>])[^>]*>/i.exec(trimmed);
        if (openMatch) {
          const tagName = openMatch[1]!;
          const selfClosed = /\/>\s*$/.test(trimmed) || new RegExp(`</${tagName}\\s*>`, 'i').test(trimmed);
          if (!selfClosed) openAgentDockTag = tagName;
        }
      }
    }

    if (i > 0 && !inFence && !openAgentDockTag && trimmed === '') {
      let restStart = nextOffset;
      while (restStart < text.length && /\s/.test(text[restStart]!)) {
        restStart += 1;
      }
      return restStart;
    }

    offset = nextOffset;
  }

  return null;
}

/**
 * 当已知上下文块（例如 `[飞书聊天上下文]` → `[回复要求]` → `[用户请求]`）之间没有空行时，
 * 定位最后一条独立成行的 `[用户请求]` / `[当前用户消息]` 之后的偏移，防止误删真实用户正文。
 */
function findLastUserWrapperOffset(text: string): number | null {
  const lines = text.split('\n');
  let offset = 0;
  let lastOffset: number | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const nextOffset = offset + line.length + (i < lines.length - 1 ? 1 : 0);
    if (STANDALONE_USER_WRAPPER_LINE_RE.test(line.trim())) {
      lastOffset = nextOffset;
    }
    offset = nextOffset;
  }

  return lastOffset;
}

/** 从飞书表情触发 prompt 中提取被标记为 `← 表情触发目标` 的消息正文。 */
function extractReactionTargetText(text: string): string {
  const line = text.split('\n').find(item => item.includes(REACTION_TARGET_MARKER));
  if (!line) return '';
  return line
    .replace(REACTION_TARGET_MARKER, '')
    .replace(/^\s*\d+\.\s*\[[^\]]*\]\s*/, '')
    .trim();
}

/**
 * 剥离首条 prompt 开头可能混入的控制/协议信封（例如 XML 交互插件协议、`<agentdock-context>`、
 * `<system-reminder>`、飞书上下文说明、`[AI替身]` 信封、表情触发引导语、上下文衔接摘要、
 * 断点续跑说明等），提取真正面向用户的请求正文。
 * 不改变用户显式提供的 `customTitle`（它走 `normalizeSessionTitle`）。
 */
export function stripLeadingControlEnvelopes(raw: string): string {
  let text = raw.replace(/\r\n?/g, '\n').trimStart();
  let strippedAny = false;

  for (let iter = 0; iter < 24 && text; iter += 1) {
    // 1. 已知控制/系统 XML 信封（<agentdock-*>、<system-reminder> 等）
    const xmlMatch = LEADING_CONTROL_XML_RE.exec(text);
    if (xmlMatch) {
      text = text.slice(xmlMatch[0].length).trimStart();
      strippedAny = true;
      continue;
    }
    // 被截断/未闭合的已知控制 XML 起始标签：视为纯控制噪音清空
    if (LEADING_UNCLOSED_CONTROL_XML_RE.test(text)) {
      text = '';
      strippedAny = true;
      break;
    }

    // 2. 断点续跑指令块：直接跳到「【中断前的原始请求】」后的原请求
    if (/^\[AgentDock\s+系统断点续跑指令\]/i.test(text)) {
      const markerIdx = text.indexOf(RECOVERY_ORIGINAL_MARKER);
      if (markerIdx >= 0) {
        text = text.slice(markerIdx + RECOVERY_ORIGINAL_MARKER.length).trimStart();
        strippedAny = true;
        continue;
      }
    }

    // 3. 会话上下文衔接块：内部含 <previous-conversation-summary>（可能有空行），整块跳到闭合标签之后
    if (/^\[AgentDock\s+会话上下文衔接\]/i.test(text)) {
      const closeIdx = text.toLowerCase().indexOf(CONTEXT_BRIDGE_CLOSE_TAG);
      if (closeIdx >= 0) {
        text = text.slice(closeIdx + CONTEXT_BRIDGE_CLOSE_TAG.length).trimStart();
        strippedAny = true;
        continue;
      }
    }

    // 4. 定时任务首行头（单换行后直接是任务正文）
    const scheduleMatch = LEADING_SCHEDULE_HEADER_RE.exec(text);
    if (scheduleMatch && text.slice(scheduleMatch[0].length).trim()) {
      text = text.slice(scheduleMatch[0].length).trimStart();
      strippedAny = true;
      continue;
    }

    // 4.5. 飞书表情触发独立会话 prompt：直接提取目标消息正文
    if (LEADING_REACTION_PROMPT_RE.test(text)) {
      text = extractReactionTargetText(text);
      strippedAny = true;
      break;
    }

    // 5. 已知方括号控制/协议区块（按空行分隔后续块或用户正文）
    const isAgentDockBracket = LEADING_AGENTDOCK_BRACKET_RE.test(text);
    const isAgentDockEnvelopeHead = !isAgentDockBracket && LEADING_AGENTDOCK_ENVELOPE_HEAD_RE.test(text);
    const isKnownContextBracket = !isAgentDockBracket && !isAgentDockEnvelopeHead && (
      LEADING_KNOWN_CONTEXT_BRACKET_RE.test(text)
      || (LEADING_KNOWN_CONTEXT_HEAD_RE.test(text) && (text.includes('\n') || FEISHU_META_FIELD_RE.test(text)))
    );
    if (isAgentDockBracket || isAgentDockEnvelopeHead || isKnownContextBracket) {
      const splitAt = findBracketBlockSplitOffset(text);
      if (splitAt !== null) {
        // 如果后面仍是已知上下文块且不含空行，下一轮会继续处理；
        // 若前半段本身已含 `[用户请求]` 且后面为空，避免跳过。
        text = text.slice(splitAt).trimStart();
        strippedAny = true;
        continue;
      }
      // 无空行但块内存在显式 `[用户请求]` / `[当前用户消息]` 行（例如 lark-avatar prompt）
      const userWrapperAt = findLastUserWrapperOffset(text);
      if (userWrapperAt !== null) {
        text = text.slice(userWrapperAt).trimStart();
        strippedAny = true;
        continue;
      }
      // 整段没有后续空行也没有 `[用户请求]`：若是纯多行协议块、被截断的已知协议头或单行停用/提醒通知，
      // 视为纯控制噪音清空；否则（例如用户手写 `[AgentDock] 帮我看下这个报错`）保留原样。
      if (
        isAgentDockEnvelopeHead
        || isKnownContextBracket
        || text.includes('\n')
        || SINGLE_LINE_CONTROL_NOTICE_RE.test(text)
      ) {
        text = '';
        strippedAny = true;
      }
      break;
    }

    // 6. 紧跟控制块之后的显式用户请求小标题（如 `[当前用户消息]\n`）
    if (strippedAny) {
      const labelMatch = LEADING_USER_WRAPPER_LABEL_RE.exec(text);
      if (labelMatch) {
        text = text.slice(labelMatch[0].length).trimStart();
        continue;
      }
    }

    break;
  }

  return text;
}

/**
 * 提取首条 prompt 被 `stripLeadingControlEnvelopes()` 剥离掉的前置控制信封原文；
 * 若 prompt 本身不带控制信封则返回空串。
 */
function extractLeadingEnvelopePrefix(raw: string | null | undefined): string {
  if (!raw) return '';
  const normalized = raw.replace(/\r\n?/g, '\n').trimStart();
  const cleaned = stripLeadingControlEnvelopes(normalized);
  if (cleaned === normalized) return '';
  if (!cleaned) return normalized;
  const idx = normalized.indexOf(cleaned);
  return idx > 0 ? normalized.slice(0, idx) : '';
}

/**
 * 检测一个 Agent 上报的 `agentTitle`（含已落盘的历史脏标题及截断前缀）是否被注入信封污染。
 * 注意：绝不用于 `customTitle`（用户显式手改标题始终原样保留）。
 */
export function isPollutedAgentTitle(
  value: string | null | undefined,
  options?: { firstPrompt?: string | null }
): boolean {
  const flat = (value ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return false;

  // 1. 已知 AgentDock 协议/提醒/上下文头（允许截断，不要求闭合 `]`）
  if (LEADING_AGENTDOCK_ENVELOPE_HEAD_RE.test(flat)) return true;

  // 2. 裸 `[AgentDock]` 后跟停用提示/提醒/强制规则（保留用户/Agent 正常的 `[AgentDock] 帮我看报错`）
  if (SINGLE_LINE_CONTROL_NOTICE_RE.test(flat)) return true;

  // 3. 已知注入规则标记
  if (flat.includes('【强制规则】')) return true;

  // 4. 已知控制/系统 XML 标签（含未闭合/截断的起始标签）
  if (LEADING_UNCLOSED_CONTROL_XML_RE.test(flat)) return true;

  // 5. 已知上下文方括号头（单行扁平化同样视为污染）
  if (LEADING_KNOWN_CONTEXT_HEAD_RE.test(flat)) {
    // `[AI替身] 真实内容` 是简化后的合法前缀；仅当它携带元信息字段或没有后续正文时才判为污染。
    if (LEADING_LARK_AVATAR_TAG_RE.test(flat)) {
      const rest = flat.replace(LEADING_LARK_AVATAR_TAG_RE, '').trim();
      return !rest || FEISHU_META_FIELD_RE.test(rest);
    }
    return true;
  }

  // 6. 飞书元信息残片（即使开头方括号被 Agent 改写/截掉，只要仍带 `名称/类型 + Chat ID: oc_...`）
  if (FEISHU_META_INLINE_RE.test(flat)) return true;

  // 7. 飞书表情触发 prompt 引导语
  if (LEADING_REACTION_PROMPT_RE.test(flat)) return true;

  // 8. 纯 `[用户请求]` / `[当前用户消息]` wrapper 标签泄露进标题
  if (LEADING_USER_WRAPPER_INLINE_RE.test(flat)) return true;

  // 9. 与首条 prompt 的已剥离信封头部高度重合（兜底未来新增的注入头）
  const envelopePrefix = extractLeadingEnvelopePrefix(options?.firstPrompt);
  if (envelopePrefix) {
    const flatEnvelope = envelopePrefix.replace(/\s+/g, ' ').trim();
    const candidate = flat.replace(/…+$/, '').trim();
    if (flatEnvelope.length >= 16 && candidate.length >= 12) {
      const compareLen = Math.min(20, candidate.length, flatEnvelope.length);
      if (flatEnvelope.startsWith(candidate.slice(0, compareLen)) && candidate.slice(0, compareLen) === flatEnvelope.slice(0, compareLen)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * 清洗 Agent 上报的 `agentTitle`：
 * - 先折叠空白并按 `maxChars` 截断；
 * - 若命中注入信封污染特征（含截断协议头与历史脏数据），返回空串以便调用方丢弃并回退到清洗后的首条 prompt；
 * - 剥离前导固定式来源/类型前缀（如 `[AI替身]`、`[定时]`、`[飞书群]`、`[侧聊]`），确保核心主题前置。
 */
export function sanitizeAgentTitle(
  value: string | null | undefined,
  options?: { firstPrompt?: string | null; maxChars?: number }
): string {
  const maxChars = options?.maxChars ?? SESSION_TITLE_MAX_CHARS;
  const flat = summarizeSessionTitle(value, maxChars);
  if (!flat) return '';
  if (isPollutedAgentTitle(value, options)) return '';
  const stripped = stripLeadingFixedTitlePrefix(flat).title;
  return summarizeSessionTitle(stripped, maxChars);
}

/**
 * 清洗飞书替身会话标题（#147）：剥离前导 `[AI替身]` 等固定前缀，只保留干净的核心主题正文；
 * 来源身份由列表右侧弱化尾标胶囊展示，无正文时返回空串（由上层回退到 Agent 名称）。
 */
export function formatLarkAvatarTitle(
  content: string | null | undefined,
  maxChars = SESSION_TITLE_MAX_CHARS
): string {
  const flat = (content ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const body = stripLeadingFixedTitlePrefix(flat).title;
  if (!body) return '';
  return summarizeSessionTitle(body, maxChars);
}

/**
 * 专门把会话首条存储 prompt 清洗并压缩成可读的一行列表/看板标题：
 * - 先剥离已知的前置控制/协议块（如 `[AgentDock 用户询问卡片协议]`、`<agentdock-context>`、`[当前飞书会话]`、`[AI替身]` 等）；
 * - 再剥离前导固定式来源/类型前缀，折叠空白并按 `maxChars` 截断；
 * - 不会影响显式 `customTitle`（它走 `normalizeSessionTitle`）。
 */
export function summarizeFirstPromptTitle(prompt: string | null | undefined, maxChars = SESSION_TITLE_MAX_CHARS): string {
  if (!prompt) return '';
  const cleaned = stripLeadingControlEnvelopes(prompt);
  const core = stripLeadingFixedTitlePrefix(cleaned).title;
  return summarizeSessionTitle(core, maxChars);
}

/**
 * 清洗一个由用户显式提供的标题（`customTitle`）。
 *
 * 和 `summarizeFirstPromptTitle` / `sanitizeAgentTitle` 的差别在于语义：这里接受的是
 * 「用户明确命名的字符串」，只做空白折叠与长度收口，绝不剥离方括号或标签前缀。
 * 全空白视为「没有标题」，返回空串。
 */
export function normalizeSessionTitle(value: string | null | undefined, maxChars = SESSION_TITLE_MAX_CHARS): string {
  return summarizeSessionTitle(value, maxChars);
}

/** 展示名的三个来源档位，与 `SessionTitleSource` 一一对应。 */
export type SessionTitleSource = 'user' | 'agent' | 'prompt';

/**
 * 按「用户手改的 > 清洗后的 Agent 上报标题 > 首条 prompt 清洗摘要」算出一个会话的展示名。
 *
 * - `customTitle` 永远优先、原样保留，不被污染规则或固定前缀清洗改写；
 * - `agentTitle` 若被注入信封污染（含历史脏数据与截断协议前缀），自动丢弃并回落到清洗后的 `firstPrompt`；
 * - 所有非用户手改标题统一剥离前导固定前缀（含 `[AI替身]`、`[飞书群]`、`[定时]`、`[侧聊]` 等），核心内容始终前置（无正文则返回 `undefined`）。
 */
export function resolveSessionTitle(input: {
  customTitle?: string | null;
  agentTitle?: string | null;
  firstPrompt?: string | null;
  source?: string | null;
}): { title: string; source: SessionTitleSource } | undefined {
  const custom = normalizeSessionTitle(input.customTitle);
  if (custom) return { title: custom, source: 'user' };
  const agent = sanitizeAgentTitle(input.agentTitle, { firstPrompt: input.firstPrompt });
  if (agent) return { title: agent, source: 'agent' };
  const prompt = summarizeFirstPromptTitle(input.firstPrompt);
  if (prompt) return { title: prompt, source: 'prompt' };
  return undefined;
}

/**
 * 统一解析会话在列表、看板等展示面的最终显示标题：
 * - 优先使用 `runtime.listSessions()` / `getSessionWithTitle()` 已算好的非污染 `session.title`；
 * - 若调用方手里只有裸 Session（或携带旧节点缓存的污染/带固定前缀 `session.title`），自动剥离固定前缀并回退 `resolveSessionTitle()`；
 * - 全部为空时与前端 `sessionLabel()` 对齐，回退到 Agent 名称或 `agentId`。
 */
export function resolveSessionDisplayTitle(
  session: {
    title?: string | null;
    titleSource?: SessionTitleSource | null;
    customTitle?: string | null;
    agentTitle?: string | null;
    source?: string | null;
    agentId: string;
  },
  options?: { agentName?: string | null; firstPrompt?: string | null }
): string {
  const precomputed = normalizeSessionTitle(session.title);
  if (precomputed) {
    if (session.titleSource === 'user') return precomputed;
    if (!isPollutedAgentTitle(precomputed, { firstPrompt: options?.firstPrompt })) {
      const stripped = stripLeadingFixedTitlePrefix(precomputed).title;
      if (stripped) return stripped;
    }
  }
  const resolved = resolveSessionTitle({
    customTitle: session.customTitle,
    agentTitle: session.agentTitle,
    firstPrompt: options?.firstPrompt,
    source: session.source
  });
  if (resolved) return resolved.title;
  return normalizeSessionTitle(options?.agentName) || session.agentId;
}
