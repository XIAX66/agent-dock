import type { Locale } from './i18n/index.js';

/** 飞书成员/机器人 open_id 格式（以小写 `ou_` 开头，后接字母、数字、下划线或连字符）。 */
export const LARK_OPEN_ID_RE = /^ou_[A-Za-z0-9_-]+$/;

/** 常见容易误填的其他飞书 ID 前缀（union_id / chat_id / app_id / message_id）。 */
export const LARK_WRONG_ID_PREFIX_RE = /^(?:on|oc|cli|om)_[A-Za-z0-9_-]+$/i;

/** 无空格的点分英文标识（如 `alice.smith`），常见于误填邮箱前缀或企业账号名。 */
export const LARK_EMAIL_PREFIX_HINT_RE = /^[a-z0-9][a-z0-9._-]*\.[a-z0-9_-]+$/i;

export type LarkAllowlistTarget = 'user' | 'bot';
export type LarkAllowlistEntryKind = 'open_id' | 'name' | 'invalid';
export type LarkAllowlistInvalidReason =
  | 'empty'
  | 'email_not_supported'
  | 'leading_at_mention'
  | 'invalid_open_id'
  | 'wrong_lark_id_prefix';
export type LarkAllowlistWarningReason = 'looks_like_email_prefix';

export interface LarkAllowlistEntryClassification {
  raw: string;
  normalized: string;
  kind: LarkAllowlistEntryKind;
  invalidReason?: LarkAllowlistInvalidReason;
  warningReason?: LarkAllowlistWarningReason;
}

export interface LarkAllowlistValidationIssue {
  entry: string;
  reason: LarkAllowlistInvalidReason;
  message: string;
}

export interface LarkAllowlistValidationWarning {
  entry: string;
  reason: LarkAllowlistWarningReason;
  message: string;
}

export interface LarkAllowlistValidationSummary {
  valid: boolean;
  invalid: LarkAllowlistValidationIssue[];
  warnings: LarkAllowlistValidationWarning[];
  openIds: string[];
  names: string[];
}

export function isValidLarkOpenId(value: string): boolean {
  return LARK_OPEN_ID_RE.test(value.trim());
}

export function normalizeLarkAllowlistNameKey(value: string): string {
  return value.trim().normalize('NFKC').toLocaleLowerCase();
}

export function normalizeLarkAllowlistEntryKey(value: string): string {
  const trimmed = value.trim();
  return LARK_OPEN_ID_RE.test(trimmed) ? trimmed : normalizeLarkAllowlistNameKey(trimmed);
}

/** 按换行、中英文逗号拆分并去重白名单输入，保留原顺序。 */
export function parseLarkAllowlistInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\n,，]/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const key = normalizeLarkAllowlistEntryKey(trimmed);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/** 识别单条白名单输入是直填 `open_id`、飞书显示姓名，还是明显无效格式。 */
export function classifyLarkAllowlistEntry(raw: string): LarkAllowlistEntryClassification {
  const normalized = raw.trim();
  if (!normalized) {
    return { raw, normalized, kind: 'invalid', invalidReason: 'empty' };
  }
  if (normalized.startsWith('@')) {
    return { raw, normalized, kind: 'invalid', invalidReason: 'leading_at_mention' };
  }
  if (normalized.includes('@')) {
    return { raw, normalized, kind: 'invalid', invalidReason: 'email_not_supported' };
  }
  if (LARK_OPEN_ID_RE.test(normalized)) {
    return { raw, normalized, kind: 'open_id' };
  }
  if (/^ou_/i.test(normalized)) {
    return { raw, normalized, kind: 'invalid', invalidReason: 'invalid_open_id' };
  }
  if (LARK_WRONG_ID_PREFIX_RE.test(normalized)) {
    return { raw, normalized, kind: 'invalid', invalidReason: 'wrong_lark_id_prefix' };
  }
  if (LARK_EMAIL_PREFIX_HINT_RE.test(normalized)) {
    return { raw, normalized, kind: 'name', warningReason: 'looks_like_email_prefix' };
  }
  return { raw, normalized, kind: 'name' };
}

export function formatLarkAllowlistInvalidReason(
  entry: string,
  reason: LarkAllowlistInvalidReason,
  locale: Locale = 'zh-CN',
  target: LarkAllowlistTarget = 'user'
): string {
  const isEn = locale === 'en-US';
  const nameLabelZh = target === 'bot' ? '机器人名称' : '飞书显示姓名';
  const nameLabelEn = target === 'bot' ? 'bot name' : 'Lark display name';
  const idLabelZh = target === 'bot' ? 'ou_ 开头的机器人 ID' : 'ou_ 开头的成员 ID';
  const idLabelEn = target === 'bot' ? 'ou_ bot ID' : 'ou_ member ID';

  switch (reason) {
    case 'email_not_supported':
      return isEn
        ? `Email "${entry}" is not supported. Enter a ${nameLabelEn} or an ${idLabelEn}.`
        : `不支持邮箱「${entry}」，请改填${nameLabelZh}或 ${idLabelZh}`;
    case 'leading_at_mention':
      return isEn
        ? `Remove the @ prefix from "${entry}" and enter the ${nameLabelEn} directly.`
        : `无需输入 @（${entry}），请直接填写${nameLabelZh}`;
    case 'invalid_open_id':
      return isEn
        ? `"${entry}" is invalid. IDs must start with lowercase ou_ with letters, numbers, _ or -.`
        : `「${entry}」格式不正确，ID 需以小写 ou_ 开头，仅含字母、数字、下划线或连字符`;
    case 'wrong_lark_id_prefix':
      return isEn
        ? `"${entry}" is not a valid member ID. Use a ${nameLabelEn} or an ${idLabelEn}.`
        : `「${entry}」不是有效 ID，请填写${nameLabelZh}或 ${idLabelZh}`;
    case 'empty':
    default:
      return isEn ? 'Allowlist entry cannot be empty.' : '白名单条目不能为空';
  }
}

export function formatLarkAllowlistWarningReason(
  entry: string,
  reason: LarkAllowlistWarningReason,
  locale: Locale = 'zh-CN'
): string {
  const isEn = locale === 'en-US';
  switch (reason) {
    case 'looks_like_email_prefix':
    default:
      return isEn
        ? `"${entry}" looks like an email prefix. Name matching checks Lark display names only—use Validate to check or enter an ou_ ID.`
        : `「${entry}」疑似邮箱前缀或账号名；按姓名匹配仅核对飞书显示名，建议点击「校验」确认或改填 ou_ ID`;
  }
}

/** 批量校验白名单条目，区分直填 open_id、普通姓名、明显非法格式与疑似邮箱前缀提醒。 */
export function validateLarkAllowlistEntries(
  entries: readonly string[],
  options: { locale?: Locale; target?: LarkAllowlistTarget } = {}
): LarkAllowlistValidationSummary {
  const locale = options.locale ?? 'zh-CN';
  const target = options.target ?? 'user';
  const invalid: LarkAllowlistValidationIssue[] = [];
  const warnings: LarkAllowlistValidationWarning[] = [];
  const openIds: string[] = [];
  const names: string[] = [];
  const seenOpenIds = new Set<string>();
  const seenNames = new Set<string>();

  for (const raw of entries) {
    const classified = classifyLarkAllowlistEntry(raw);
    if (classified.kind === 'invalid') {
      const reason = classified.invalidReason ?? 'empty';
      invalid.push({
        entry: classified.normalized || raw,
        reason,
        message: formatLarkAllowlistInvalidReason(classified.normalized || raw, reason, locale, target)
      });
      continue;
    }
    if (classified.kind === 'open_id') {
      if (!seenOpenIds.has(classified.normalized)) {
        seenOpenIds.add(classified.normalized);
        openIds.push(classified.normalized);
      }
      continue;
    }
    const nameKey = normalizeLarkAllowlistNameKey(classified.normalized);
    if (!seenNames.has(nameKey)) {
      seenNames.add(nameKey);
      names.push(classified.normalized);
    }
    if (classified.warningReason) {
      warnings.push({
        entry: classified.normalized,
        reason: classified.warningReason,
        message: formatLarkAllowlistWarningReason(classified.normalized, classified.warningReason, locale)
      });
    }
  }

  return {
    valid: invalid.length === 0,
    invalid,
    warnings,
    openIds,
    names
  };
}
