/**
 * ACP opaque 模型值的安全解码与目录匹配工具。
 *
 * 单一不变量（Single Invariant）：
 * - ACP 规范中 `SessionConfigValueId` 是 opaque 的（例如 DeepSeek Harness / `dsh-acp`
 *   把 `(provider, model)` 编码为 `JSON.stringify([provider, model])`，即
 *   `["magpie","workbuddy/deepseek-v4.1-flash"]`）。
 * - **持久化存储**（`sessions.model`、`agents.model`、`extraModels` 等）与
 *   **ACP 写回**（`set_config_option` / `setModel` / `sessionOptions.model`）一律保留原始 wire 值，
 *   绝不凭空把任意含 `/` 的模型 ID 编码成 JSON 数组，避免破坏 acpx replay 或误伤非 dsh Agent。
 * - 仅在**展示**、**搜索/用户输入对齐已有目录**、**额度归属归一化（magpie-usage）**三个边界层
 *   使用本模块进行安全解码。
 */

export interface DecodedOpaqueModelValue {
  /** Agent 内部路由 provider（例如 dsh-acp 里的 `magpie`）。 */
  provider: string;
  /** 该 provider 下的模型标识（例如 `workbuddy/deepseek-v4.1-flash`）。 */
  model: string;
}

/**
 * 解码形如 `["provider","model"]` 的 2 元非空字符串 JSON 数组；
 * 其它任何形态（普通模型 ID、含 `/` 模型 ID、坏 JSON、非 2 元数组等）一律返回 `undefined`。
 */
export function decodeOpaqueModelValue(raw: unknown): DecodedOpaqueModelValue | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  // 先做廉价的形状短路，避免普通模型 ID 进入 JSON.parse。
  if (trimmed.length < 7 || !trimmed.startsWith('[') || !trimmed.endsWith(']')) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) return undefined;
  const provider = typeof parsed[0] === 'string' ? parsed[0].trim() : '';
  const model = typeof parsed[1] === 'string' ? parsed[1].trim() : '';
  if (!provider || !model) return undefined;
  return { provider, model };
}

/** 判断值是否为 ACP opaque 2 元数组编码的模型值。 */
export function isOpaqueModelValue(raw: unknown): boolean {
  return decodeOpaqueModelValue(raw) !== undefined;
}

/**
 * 将 opaque 模型值格式化为面向人类与额度解析的可读 ID（`provider/model`）；
 * 非 opaque 值原样返回（不改动 Codex / Claude / Agy / OMP 等任何常规模型 ID）。
 */
export function formatModelDisplayId(raw: string): string {
  const decoded = decodeOpaqueModelValue(raw);
  if (!decoded) return raw;
  const prefix = `${decoded.provider.toLowerCase()}/`;
  if (decoded.model.toLowerCase().startsWith(prefix)) {
    return decoded.model;
  }
  return `${decoded.provider}/${decoded.model}`;
}

/**
 * 在已知的 ACP 通告模型 wire 值目录中，将用户/调用方请求的模型安全对齐到真实 wire 值：
 * 1. wire 值精确匹配（大小写精确 → 大小写不敏感）；
 * 2. 仅针对目录中实际为 opaque 编码的条目，按可读 ID（`provider/model`）匹配（大小写精确 → 忽略大小写）；
 * 3. 仅针对目录中实际为 opaque 编码的条目，按省略外层 provider 的 `model` 后半段匹配，且**仅唯一命中时采用**。
 *
 * 绝不凭空编造不在 `advertisedValues` 中的 JSON 数组，对非 opaque 目录零误伤。
 */
export function resolveAdvertisedModelValue(
  requested: string,
  advertisedValues: readonly string[]
): string | undefined {
  const target = requested.trim();
  if (!target || advertisedValues.length === 0) return undefined;

  // 1. 原始 wire 值直接命中（优先精确，其次大小写不敏感）
  for (const value of advertisedValues) {
    if (value === target) return value;
  }
  const lower = target.toLowerCase();
  for (const value of advertisedValues) {
    if (value.toLowerCase() === lower) return value;
  }

  // 2 & 3. 仅对目录里确实是 opaque tuple 的候选做可读 ID / 唯一无外层 provider 匹配
  const opaqueCandidates: Array<{ wire: string; display: string; displayLower: string; model: string; modelLower: string }> = [];
  for (const value of advertisedValues) {
    const decoded = decodeOpaqueModelValue(value);
    if (!decoded) continue;
    const display = formatModelDisplayId(value);
    opaqueCandidates.push({
      wire: value,
      display,
      displayLower: display.toLowerCase(),
      model: decoded.model,
      modelLower: decoded.model.toLowerCase()
    });
  }
  if (opaqueCandidates.length === 0) return undefined;

  const exactDisplay = opaqueCandidates.find(item => item.display === target);
  if (exactDisplay) return exactDisplay.wire;

  const ciDisplay = opaqueCandidates.find(item => item.displayLower === lower);
  if (ciDisplay) return ciDisplay.wire;

  const exactModelMatches = opaqueCandidates.filter(item => item.model === target);
  if (exactModelMatches.length === 1) return exactModelMatches[0]!.wire;
  if (exactModelMatches.length > 1) return undefined;

  const ciModelMatches = opaqueCandidates.filter(item => item.modelLower === lower);
  if (ciModelMatches.length === 1) return ciModelMatches[0]!.wire;

  return undefined;
}
