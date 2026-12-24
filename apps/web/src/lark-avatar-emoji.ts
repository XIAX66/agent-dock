import {
  MAX_LARK_REACTION_TRIGGER_EMOJIS,
  findLarkReactionEmoji,
  larkReactionEmojiOptions,
  localizeLarkReactionEmojiLabel,
  normalizeLarkReactionEmoji,
  resolveLarkReactionTriggerEmojis,
  type Locale
} from '@agent-dock/agent-dock-shared';
import { bi, getCurrentLocale } from './i18n';

export const QUICK_PICK_REACTION_EMOJIS = ['OnIt', 'OK', 'DONE', 'THUMBSUP', 'Fire', 'GLANCE'] as const;

export interface ReactionEmojiRow {
  code: string;
  emoji: string;
  label: string;
  /** 中文原始名，便于中英混合搜索。 */
  zhLabel?: string;
  /** 历史配置不在常用集合里；保留而不是清空。 */
  custom: boolean;
}

export interface ReactionEmojiSelection {
  code: string;
  emoji: string;
  label: string;
  custom: boolean;
}

const unknownPreview = (code: string): string => {
  const normalized = code.trim();
  if (!normalized) return '＋';
  // 历史值如果是 unicode 表情，直接展示；否则给一个中性占位符，避免编造不存在的飞书表情。
  return /\p{Extended_Pictographic}/u.test(normalized) ? normalized : '•';
};

/** 归一化单个展示值（优先回正常用代码，否则原样去空白保留）。 */
const canonicalEmojiCode = (raw: string): string => {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return normalizeLarkReactionEmoji(trimmed) ?? trimmed;
};

/** 从接口配置对象中安全读取多选目标触发表情（兼容历史单值 reactionTriggerEmoji）。 */
export function resolveReactionTriggerEmojis(
  cfg?: { reactionTriggerEmojis?: unknown; reactionTriggerEmoji?: unknown } | null,
  max = MAX_LARK_REACTION_TRIGGER_EMOJIS
): string[] {
  return resolveLarkReactionTriggerEmojis(cfg, max);
}

/** 构造所有常用表情行（不含自定义值）。 */
const curatedReactionEmojiRows = (locale: Locale): ReactionEmojiRow[] =>
  larkReactionEmojiOptions.map(option => ({
    ...option,
    zhLabel: option.label,
    label: localizeLarkReactionEmojiLabel(option.code, option.label, locale),
    custom: false
  }));

/** 单选下拉列表：未选择时是常用集合；历史自定义值置顶并标记，便于保留。 */
export function reactionEmojiRows(current: string, locale: Locale = getCurrentLocale()): ReactionEmojiRow[] {
  const value = current.trim();
  const known = curatedReactionEmojiRows(locale);
  if (!value) return known;
  if (findLarkReactionEmoji(normalizeLarkReactionEmoji(value) ?? value)) return known;
  return [
    {
      code: value,
      emoji: unknownPreview(value),
      label: bi('当前配置（不在常用集合）', 'Current value (not in common list)', locale),
      custom: true
    },
    ...known
  ];
}

/** 多选下拉列表：所有不在常用集合中的历史自定义值全部置顶保留，其后列出完整常用表情集合。 */
export function reactionEmojiListRows(values: readonly string[], locale: Locale = getCurrentLocale()): ReactionEmojiRow[] {
  const known = curatedReactionEmojiRows(locale);
  const customRows: ReactionEmojiRow[] = [];
  const seenCustom = new Set<string>();
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const canonical = normalizeLarkReactionEmoji(trimmed) ?? trimmed;
    if (findLarkReactionEmoji(canonical)) continue;
    const key = canonical.toLowerCase();
    if (seenCustom.has(key)) continue;
    seenCustom.add(key);
    customRows.push({
      code: trimmed,
      emoji: unknownPreview(trimmed),
      label: bi('当前配置（不在常用集合）', 'Current value (not in common list)', locale),
      custom: true
    });
  }
  return [...customRows, ...known];
}

/** 单选按钮上的回显：选中项或历史自定义值。 */
export function reactionEmojiSelection(current: string, locale: Locale = getCurrentLocale()): ReactionEmojiSelection | undefined {
  const value = current.trim();
  if (!value) return undefined;
  const known = findLarkReactionEmoji(normalizeLarkReactionEmoji(value) ?? value);
  return known
    ? {
        ...known,
        label: localizeLarkReactionEmojiLabel(known.code, known.label, locale),
        custom: false
      }
    : {
        code: value,
        emoji: unknownPreview(value),
        label: bi('当前值', 'Current value', locale),
        custom: true
      };
}

/** 多选已选 chips 列表（去重、保序）。 */
export function reactionEmojiSelections(values: readonly string[], locale: Locale = getCurrentLocale()): ReactionEmojiSelection[] {
  const seen = new Set<string>();
  const selections: ReactionEmojiSelection[] = [];
  for (const raw of values) {
    const selection = reactionEmojiSelection(raw, locale);
    if (!selection) continue;
    const key = selection.code.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    selections.push(selection);
  }
  return selections;
}

export function reactionEmojiIsCustom(current: string): boolean {
  const value = current.trim();
  return Boolean(value) && !findLarkReactionEmoji(normalizeLarkReactionEmoji(value) ?? value);
}

/** 提取多选列表中所有不在常用集合里的自定义代码（保序去重）。 */
export function reactionEmojiCustomValues(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const custom: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed || !reactionEmojiIsCustom(trimmed)) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    custom.push(trimmed);
  }
  return custom;
}

/** 切换多选列表中的某个 emoji（存在则移除，不存在且未达上限则追加；大小写不敏感去重）。 */
export function toggleReactionEmojiValue(
  values: readonly string[],
  code: string,
  max = MAX_LARK_REACTION_TRIGGER_EMOJIS
): string[] {
  const target = canonicalEmojiCode(code);
  if (!target) return [...values];
  const targetKey = target.toLowerCase();
  const normalized: string[] = [];
  const seen = new Set<string>();
  let removed = false;
  for (const item of values) {
    const canonical = canonicalEmojiCode(item);
    if (!canonical) continue;
    const key = canonical.toLowerCase();
    if (key === targetKey) {
      removed = true;
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(canonical);
  }
  if (removed) return normalized;
  if (normalized.length >= max) return normalized;
  return [...normalized, target];
}

/** 从多选列表中移除某个 emoji（大小写不敏感）。 */
export function removeReactionEmojiValue(values: readonly string[], code: string): string[] {
  const target = canonicalEmojiCode(code);
  if (!target) return [...values];
  const targetKey = target.toLowerCase();
  return values.filter(item => canonicalEmojiCode(item).toLowerCase() !== targetKey);
}

/**
 * 解析搜索框输入的合法自定义飞书 `emoji_type` 代码候选项：
 * - 与服务端 `normalizeLarkReactionEmoji` 及飞书 `/reaction emoji add` 校验口径完全一致；
 * - 若规范化后已精确命中预设列表或已在当前已选列表中（大小写不敏感），返回 `undefined`；
 * - 否则返回 `{ code, emoji }`，供前端展示「添加/使用自定义表情代码 `xxx`」入口。
 */
export function resolveCustomReactionEmojiCandidate(
  query: string,
  existingCodes: readonly string[] = []
): { code: string; emoji: string } | undefined {
  const trimmed = query.trim();
  if (!trimmed) return undefined;
  const normalized = normalizeLarkReactionEmoji(trimmed);
  if (!normalized) return undefined;
  if (findLarkReactionEmoji(normalized)) return undefined;
  const targetKey = normalized.toLowerCase();
  if (existingCodes.some(item => canonicalEmojiCode(item).toLowerCase() === targetKey)) {
    return undefined;
  }
  return {
    code: normalized,
    emoji: unknownPreview(normalized)
  };
}

/** 按关键词过滤多选/单选表情列表（匹配代码、当前语言名、中文名或 emoji 预览字符）。 */
export function filterReactionEmojiRows(rows: readonly ReactionEmojiRow[], query: string): ReactionEmojiRow[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...rows];
  return rows.filter(row => {
    if (row.code.toLowerCase().includes(q)) return true;
    if (row.label.toLowerCase().includes(q)) return true;
    if (row.zhLabel && row.zhLabel.toLowerCase().includes(q)) return true;
    if (row.emoji.includes(query.trim())) return true;
    return false;
  });
}

/** 单选兼容写入载荷（保留给旧单选调用方）。 */
export function reactionEmojiPayload(current: string): { reactionTriggerEmoji: string } {
  return { reactionTriggerEmoji: current.trim() };
}

/** 多选写入载荷：同时提交数组与首个兼容单值，确保新旧版本平滑衔接。 */
export function reactionEmojiListPayload(
  values: readonly string[],
  max = MAX_LARK_REACTION_TRIGGER_EMOJIS
): { reactionTriggerEmojis: string[]; reactionTriggerEmoji: string } {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const canonical = normalizeLarkReactionEmoji(trimmed) ?? trimmed;
    const key = canonical.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(canonical);
    if (normalized.length >= max) break;
  }
  return {
    reactionTriggerEmojis: normalized,
    reactionTriggerEmoji: normalized[0] ?? ''
  };
}
