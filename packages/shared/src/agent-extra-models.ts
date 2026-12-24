import { z } from 'zod';

/** 不允许出现在模型 ID 中的 ASCII 控制字符（含 NUL / 换行 / 制表符）。 */
function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** 用于批量输入/粘贴拆分模型 ID 的分隔符（换行、中英文逗号、中英文分号）。 */
const EXTRA_MODELS_DELIMITER_CHAR = /[\r\n,，;；]/;

/**
 * 按换行/中英文逗号/分号拆分模型 ID 列表，同时保护 JSON 数组等方括号包裹值（如 `["magpie","workbuddy/deepseek-v4.1-flash"]`）
 * 内部的逗号不被切碎。
 */
function splitExtraModelsInput(raw: string): string[] {
  const parts: string[] = [];
  let current = '';
  let bracketDepth = 0;
  let inDoubleQuote = false;
  let escaped = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && inDoubleQuote) {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === '"' && bracketDepth > 0) {
      inDoubleQuote = !inDoubleQuote;
      current += ch;
      continue;
    }
    if (!inDoubleQuote) {
      if (ch === '[') {
        bracketDepth += 1;
        current += ch;
        continue;
      }
      if (ch === ']' && bracketDepth > 0) {
        bracketDepth -= 1;
        current += ch;
        continue;
      }
      if (bracketDepth === 0 && EXTRA_MODELS_DELIMITER_CHAR.test(ch)) {
        if (current.trim()) parts.push(current);
        current = '';
        continue;
      }
    } else if (ch === '\r' || ch === '\n') {
      // 未闭合引号跨行时复位状态，避免吞掉后续行。
      inDoubleQuote = false;
      bracketDepth = 0;
      if (current.trim()) parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current);
  return parts;
}

export function isValidAgentExtraModelId(id: string): boolean {
  const trimmed = id.trim();
  return trimmed.length > 0 && !hasControlChar(trimmed);
}

/** 归一化额外模型列表：trim、去空、保序去重。 */
export function normalizeAgentExtraModels(models?: ReadonlyArray<string>): string[] {
  if (!models?.length) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of models) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

/** 解析用户输入的单个或批量粘贴文本（支持换行、逗号、分号分隔），返回去重后的模型 ID 列表。 */
export function parseAgentExtraModelsInput(raw: string): string[] {
  if (!raw.trim()) return [];
  return normalizeAgentExtraModels(splitExtraModelsInput(raw));
}

/** 比较两个字符串数组是否按顺序完全一致。 */
export function areAgentExtraModelsEqual(a?: ReadonlyArray<string>, b?: ReadonlyArray<string>): boolean {
  const left = normalizeAgentExtraModels(a);
  const right = normalizeAgentExtraModels(b);
  if (left.length !== right.length) return false;
  return left.every((item, idx) => item === right[idx]);
}

/**
 * Agent 默认 `model` Schema：
 * - 允许传 `null`、空串或纯空白显式清空（归一化为 `undefined`，恢复运行时默认）；
 * - 拒绝含控制字符的模型 ID；非空值自动 trim。
 */
export const agentModelSchema = z.string().nullable().superRefine((raw, ctx) => {
  if (raw == null) return;
  const trimmed = raw.trim();
  if (!trimmed) return;
  if (hasControlChar(trimmed)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: '默认模型 ID 不能包含控制字符'
    });
  }
}).transform(raw => {
  if (raw == null) return undefined;
  const trimmed = raw.trim();
  return trimmed || undefined;
});

/**
 * Agent `extraModels` Schema：
 * - 拒绝含控制字符的模型 ID；
 * - 自动 trim、忽略空白项并保序去重。
 */
export const agentExtraModelsSchema = z.array(z.string()).superRefine((list, ctx) => {
  list.forEach((raw, index) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (hasControlChar(trimmed)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [index],
        message: '模型 ID 不能包含控制字符'
      });
    }
  });
}).transform(list => normalizeAgentExtraModels(list));
