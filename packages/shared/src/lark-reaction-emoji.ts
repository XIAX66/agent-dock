/**
 * 飞书 reaction 常用 emoji_type。
 *
 * 代码来自飞书官方《表情回复 emoji 列表》：
 * https://open.feishu.cn/document/server-docs/im-v1/message-reaction/emojis-introduce
 * 注意 `Fire`、`Trophy`、`Music` 等是大小写敏感的混合大小写代码，不能统一转大写。
 */

export interface LarkReactionEmojiOption {
  /** 飞书 emoji_type 原文。 */
  code: string;
  /** 选择器里的预览字符。 */
  emoji: string;
  /** 中文名，便于不认识 emoji 代码的人选择。 */
  label: string;
}

export const DEFAULT_LARK_ACK_REACTION_EMOJI = 'OnIt';

export const larkReactionEmojiOptions: readonly LarkReactionEmojiOption[] = [
  { code: 'OnIt', emoji: '🏃', label: '在办了 / 收到' },
  { code: 'THUMBSUP', emoji: '👍', label: '点赞' },
  { code: 'OK', emoji: '👌', label: '好的' },
  { code: 'DONE', emoji: '✅', label: '完成' },
  { code: 'HEART', emoji: '❤️', label: '爱心' },
  { code: 'SMILE', emoji: '😄', label: '微笑' },
  { code: 'LAUGH', emoji: '😂', label: '大笑' },
  { code: 'Fire', emoji: '🔥', label: '火' },
  { code: 'PARTY', emoji: '🎉', label: '庆祝' },
  { code: 'GLANCE', emoji: '👀', label: '偷看（眼睛）' },
  { code: 'CLAP', emoji: '👏', label: '鼓掌' },
  { code: 'FINGERHEART', emoji: '🫰', label: '比心' },
  { code: 'PRAISE', emoji: '🙌', label: '赞赏' },
  { code: 'JIAYI', emoji: '☝️', label: '加一' },
  { code: 'WINK', emoji: '😉', label: '眨眼' },
  { code: 'BLUSH', emoji: '😊', label: '害羞' },
  { code: 'YEAH', emoji: '✌️', label: '耶' },
  { code: 'WOW', emoji: '😮', label: '哇' },
  { code: 'LOVE', emoji: '😍', label: '爱了' },
  { code: 'MUSCLE', emoji: '💪', label: '加油' },
  { code: 'THANKS', emoji: '🙏', label: '感谢' },
  { code: 'APPLAUSE', emoji: '👏', label: '喝彩' },
  { code: 'ROSE', emoji: '🌹', label: '玫瑰' },
  { code: 'BEER', emoji: '🍺', label: '啤酒' },
  { code: 'CAKE', emoji: '🎂', label: '蛋糕' },
  { code: 'GIFT', emoji: '🎁', label: '礼物' },
  { code: 'Trophy', emoji: '🏆', label: '奖杯' },
  { code: 'BOMB', emoji: '💣', label: '炸弹' },
  { code: 'Music', emoji: '🎵', label: '音乐' },
  { code: 'FIREWORKS', emoji: '🎆', label: '烟花' },
  { code: 'HEARTBROKEN', emoji: '💔', label: '心碎' },
  { code: 'POOP', emoji: '💩', label: '便便' },
  { code: 'Hundred', emoji: '💯', label: '一百分' },
  { code: 'CheckMark', emoji: '✔️', label: '勾' },
  { code: 'CrossMark', emoji: '❌', label: '叉' },
  { code: 'Coffee', emoji: '☕', label: '咖啡' },
  { code: 'Pin', emoji: '📌', label: '图钉' },
  { code: 'SALUTE', emoji: '🫡', label: '敬礼' },
  { code: 'OKR', emoji: '🎯', label: 'OKR / 目标' },
  { code: 'ThumbsDown', emoji: '👎', label: '踩' },
  { code: 'NO', emoji: '🚫', label: '不行' }
];

const emojiKey = (value: string): string => value.replace(/\uFE0F/g, '');
const byCode = new Map(larkReactionEmojiOptions.map(option => [option.code, option]));
const byLowerCode = new Map(larkReactionEmojiOptions.map(option => [option.code.toLowerCase(), option.code]));
const byEmoji = new Map(larkReactionEmojiOptions.map(option => [emojiKey(option.emoji), option.code]));

/** 官方列表里常见、但不在常用集合里的 unicode 预览。 */
const extraEmojiAliases: Record<string, string> = {
  '🏃‍♂️': 'OnIt',
  '🏃‍♀️': 'OnIt',
  '😀': 'SMILE',
  '😃': 'SMILE',
  '😁': 'SMILE',
  '😊': 'BLUSH',
  '🫶': 'FINGERHEART',
  '🙌': 'PRAISE',
  '✌️': 'YEAH',
  '💯': 'Hundred',
  '☕': 'Coffee',
  '🎯': 'OKR',
  '📌': 'Pin',
  '👎': 'ThumbsDown',
  '✖': 'CrossMark',
  '✖️': 'CrossMark',
  '❎': 'CrossMark',
  '🚫': 'NO',
  '☑': 'CheckMark',
  '☑️': 'CheckMark'
};

export const MAX_LARK_REACTION_TRIGGER_EMOJIS = 10;

export function findLarkReactionEmoji(code: string): LarkReactionEmojiOption | undefined {
  return byCode.get(code.trim());
}

/**
 * 规范化为飞书的 emoji_type。
 * - 空串表示「未选择」；
 * - 已在常用集合里的代码大小写不敏感地回正（`fire` → `Fire`）；
 * - 历史自定义值只要是代码形态就原样保留，不因为前端收窄而丢掉；
 * - 常见 unicode emoji 转成对应代码；
 * - 其他内容返回 undefined，由调用方报 400。
 */
export function normalizeLarkReactionEmoji(input: unknown): string | undefined {
  if (input === null || input === undefined) return '';
  if (typeof input !== 'string') return undefined;
  const raw = input.trim();
  if (!raw) return '';
  const stripped = raw.replace(/^:+|:+$/g, '').trim();
  if (!stripped) return '';

  const exact = byCode.get(stripped);
  if (exact) return exact.code;
  const known = byLowerCode.get(stripped.toLowerCase());
  if (known) return known;

  const emojiCode = byEmoji.get(emojiKey(stripped)) ?? extraEmojiAliases[stripped] ?? extraEmojiAliases[emojiKey(stripped)];
  if (emojiCode) return emojiCode;

  // 飞书还有 `2022` 这类纯数字代码；历史自定义值也允许是普通代码形态。
  return /^[A-Za-z0-9][A-Za-z0-9_]*$/.test(stripped) ? stripped : undefined;
}

/**
 * 严格规范化多选触发表情数组（用于写入校验）：
 * - 必须是字符串数组；
 * - 每项空串忽略，非空项必须能通过 `normalizeLarkReactionEmoji`；
 * - 大小写不敏感去重并保持首次出现顺序；
 * - 超出上限或含非法项时返回 `undefined`（可由调用方细化报错或用 `validateLarkReactionEmojiList` 获取原因）。
 */
export type LarkReactionEmojiListValidation =
  | { ok: true; emojis: string[] }
  | { ok: false; reason: 'not_array' | 'invalid_item' | 'too_many'; invalidValue?: unknown; max?: number };

export function validateLarkReactionEmojiList(
  input: unknown,
  max = MAX_LARK_REACTION_TRIGGER_EMOJIS
): LarkReactionEmojiListValidation {
  if (!Array.isArray(input)) {
    return { ok: false, reason: 'not_array' };
  }
  const seen = new Set<string>();
  const emojis: string[] = [];
  for (const item of input) {
    if (typeof item !== 'string') {
      return { ok: false, reason: 'invalid_item', invalidValue: item };
    }
    const normalized = normalizeLarkReactionEmoji(item);
    if (normalized === undefined) {
      return { ok: false, reason: 'invalid_item', invalidValue: item };
    }
    if (!normalized) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    emojis.push(normalized);
    if (emojis.length > max) {
      return { ok: false, reason: 'too_many', max };
    }
  }
  return { ok: true, emojis };
}

export function normalizeLarkReactionEmojiList(
  input: unknown,
  max = MAX_LARK_REACTION_TRIGGER_EMOJIS
): string[] | undefined {
  const result = validateLarkReactionEmojiList(input, max);
  return result.ok ? result.emojis : undefined;
}

/**
 * 容错读取配置中的目标触发表情列表（用于读库/前端回显/老配置平滑迁移）：
 * - 优先使用 `reactionTriggerEmojis`（跳过空值/无效项，大小写不敏感去重、保序、截断至上限）；
 * - 若新字段为空或缺失，自动从历史单值 `reactionTriggerEmoji` 迁移成单元素数组。
 */
export function resolveLarkReactionTriggerEmojis(
  input: { reactionTriggerEmojis?: unknown; reactionTriggerEmoji?: unknown } | null | undefined,
  max = MAX_LARK_REACTION_TRIGGER_EMOJIS
): string[] {
  if (!input) return [];
  if (Array.isArray(input.reactionTriggerEmojis)) {
    const seen = new Set<string>();
    const emojis: string[] = [];
    for (const item of input.reactionTriggerEmojis) {
      const normalized = normalizeLarkReactionEmoji(item);
      if (!normalized) continue;
      const key = normalized.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      emojis.push(normalized);
      if (emojis.length >= max) break;
    }
    if (emojis.length > 0) return emojis;
  }
  const legacy = normalizeLarkReactionEmoji(input.reactionTriggerEmoji);
  return legacy ? [legacy] : [];
}

/**
 * 判断事件 emoji 是否命中配置列表中的任一项（大小写不敏感，支持 `:ok:` / `👌` 等等价写法）。
 * 命中时返回配置列表中的规范化代码，未命中返回 `undefined`。
 */
export function matchesLarkReactionEmoji(
  emojiType: unknown,
  configured: readonly string[]
): string | undefined {
  const normalized = normalizeLarkReactionEmoji(emojiType);
  if (!normalized) return undefined;
  const target = normalized.toLowerCase();
  return configured.find(code => code.toLowerCase() === target);
}
