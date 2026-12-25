import {
  AGENT_TIMEOUT_MAX_SECONDS,
  AGENT_TIMEOUT_MIN_SECONDS,
  DEFAULT_AGENT_MODEL_TIMEOUT_SECONDS,
  DEFAULT_AGENT_TOOL_TIMEOUT_SECONDS,
  formatModelDisplayId,
  isSensitiveAgentEnvKey,
  isValidAgentEnvKey,
  isValidAgentExtraModelId,
  isValidAgentTimeoutSeconds,
  mergeAgentEnv,
  normalizeAgentExtraModels,
  parseAgentExtraModelsInput,
  parseAgentTimeoutEnvOverrides,
  resolveAdvertisedModelValue,
  resolveAgentEnvLayers
} from '@agent-dock/agent-dock-shared';
import type { Agent } from './api';
import { bi } from './i18n';

export {
  AGENT_TIMEOUT_MAX_SECONDS,
  AGENT_TIMEOUT_MIN_SECONDS,
  DEFAULT_AGENT_MODEL_TIMEOUT_SECONDS,
  DEFAULT_AGENT_TOOL_TIMEOUT_SECONDS,
  isSensitiveAgentEnvKey,
  isValidAgentEnvKey,
  isValidAgentExtraModelId,
  isValidAgentTimeoutSeconds,
  normalizeAgentExtraModels,
  parseAgentExtraModelsInput
};

export interface EnvEntryDraft {
  /** 前端列表渲染稳定 key，避免编辑变量名时输入失焦。 */
  uid: string;
  key: string;
  value: string;
}

export interface EnvEntryError {
  index: number;
  uid: string;
  field: 'key' | 'value';
  message: string;
}

export interface DotenvParseError {
  line: number;
  message: string;
}

/**
 * Agent 表单的草稿与校验。
 *
 * - 自定义 Agent 可编辑：名称、启动命令、启动参数（可选）、工作目录（可选）、默认模型（可选）、额外环境变量（可选）、额外模型（可选）。
 * - 内置 Agent 的名称/命令/参数/工作目录由本机扫描得出（只读），默认模型、额外环境变量与额外模型允许覆盖、清空与增删。
 *
 * id 不再由用户填写：从名称派生。内置 Agent 的 id 是机器给的且不可改（AGENT_ID_IMMUTABLE），
 * 自定义 Agent 让人手填 id 只是多一个要解释的规则。
 */
export interface AgentFormDraft {
  name: string;
  command: string;
  args?: string;
  cwd: string;
  model?: string;
  envEntries?: EnvEntryDraft[];
  extraModels?: string[];
  /** 等待模型响应超时输入文本（始终展示真实具体生效秒数，如 "600" / "1200"）。 */
  modelTimeout?: string;
  /** 是否显式覆写等待模型响应超时；false 时提交省略 modelTimeout，保留自动放宽与环境变量回退策略。 */
  modelTimeoutCustom?: boolean;
  /** 工具执行超时输入文本（始终展示真实具体生效秒数，如 "1800" / "3600"）。 */
  toolTimeout?: string;
  /** 是否显式覆写工具执行超时；false 时提交省略 toolTimeout，保留自动策略。 */
  toolTimeoutCustom?: boolean;
}

export interface AgentTimeoutDefaults {
  /** 未显式覆写时的默认等待模型响应超时（秒，已考虑 agent.timeout 与环境变量覆写）。 */
  baseModelSeconds: number;
  /** 未显式覆写时的默认工具执行超时（秒，已考虑环境变量覆写与不低于模型等待超时规则）。 */
  baseToolSeconds: number;
  /** 来自 Agent 自身 env 的环境变量覆写（如有）。 */
  envModelSeconds?: number;
  envToolSeconds?: number;
  /** 未自定义时是否会自动按思考深度放宽（默认 600s 且无环境变量覆写）。 */
  relaxesWithReasoningEffort: boolean;
}

export interface AgentModelAvailabilityState {
  configuredModel: string;
  isUnavailable: boolean;
  availableModels: Array<{ id: string; name: string; displayId?: string }>;
  suggestedModel?: string;
  runtimeDefaultModel?: string;
  probeWarning?: string;
}

export interface FormError { field: keyof AgentFormDraft; message: string }

export interface KnownCliLaunchHint {
  cli: string;
  builtinId: string;
  builtinName: string;
  /** 建议补全到「启动参数」的文本；若该内置 CLI 依赖专用桥接脚本（如 claude/codex），则为 undefined。 */
  suggestedArgs?: string;
  /** 用户把带参数的完整命令（如 `agy acp`）整段粘贴进「启动命令」时给出拆分建议。 */
  suggestedCommand?: string;
  message: string;
}

const idPattern = /^[a-z0-9][a-z0-9-_]*$/;
let envEntryUidSeq = 0;

export function makeEnvEntryUid(): string {
  envEntryUidSeq += 1;
  return `env_${envEntryUidSeq}`;
}

export function createEnvEntry(key = '', value = ''): EnvEntryDraft {
  return { uid: makeEnvEntryUid(), key, value };
}

export function envRecordToEntries(record?: Record<string, string>): EnvEntryDraft[] {
  return Object.entries(record ?? {}).map(([key, value]) => createEnvEntry(key, value));
}

export function validateEnvEntries(entries: EnvEntryDraft[] = []): EnvEntryError[] {
  const errors: EnvEntryError[] = [];
  const seen = new Map<string, number>();

  entries.forEach((entry, index) => {
    const trimmedKey = entry.key.trim();
    const isCompletelyBlank = !trimmedKey && entry.value === '';
    if (isCompletelyBlank) return;

    if (!trimmedKey) {
      errors.push({
        index,
        uid: entry.uid,
        field: 'key',
        message: bi('环境变量名不能为空', 'Variable name is required')
      });
    } else if (!isValidAgentEnvKey(trimmedKey)) {
      errors.push({
        index,
        uid: entry.uid,
        field: 'key',
        message: bi(
          '变量名仅允许字母、数字与下划线，且不能以数字开头',
          'Use letters, digits, and underscores only; cannot start with a digit'
        )
      });
    } else if (seen.has(trimmedKey)) {
      errors.push({
        index,
        uid: entry.uid,
        field: 'key',
        message: bi(`重复的环境变量名：${trimmedKey}`, `Duplicate variable name: ${trimmedKey}`)
      });
    } else {
      seen.set(trimmedKey, index);
    }

    if (entry.value.includes('\0')) {
      errors.push({
        index,
        uid: entry.uid,
        field: 'value',
        message: bi('变量值不能包含空字符', 'Value cannot contain NUL characters')
      });
    }
  });

  return errors;
}

export function entriesToEnvRecord(entries: EnvEntryDraft[] = []): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of entries) {
    const key = entry.key.trim();
    if (!key && entry.value === '') continue;
    if (!key) continue;
    result[key] = entry.value;
  }
  return result;
}

/** 将 Key-Value 列表格式化为易读的 `.env` 文本。 */
export function formatDotenvText(entries: EnvEntryDraft[] = []): string {
  const lines: string[] = [];
  for (const entry of entries) {
    const key = entry.key.trim();
    if (!key && entry.value === '') continue;
    const rawValue = entry.value;
    const needsQuotes = rawValue !== rawValue.trim()
      || /[\r\n"'#]/.test(rawValue);
    const serialized = needsQuotes
      ? `"${rawValue.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\r').replace(/\n/g, '\\n')}"`
      : rawValue;
    lines.push(`${key}=${serialized}`);
  }
  return lines.join('\n');
}

function unescapeDoubleQuoted(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    if (ch === '\\' && i + 1 < value.length) {
      const next = value[i + 1]!;
      if (next === 'n') { out += '\n'; i += 1; continue; }
      if (next === 'r') { out += '\r'; i += 1; continue; }
      if (next === 't') { out += '\t'; i += 1; continue; }
      if (next === '"' || next === '\\') { out += next; i += 1; continue; }
    }
    out += ch;
  }
  return out;
}

/** 解析 `.env` 文本（支持 `#` 注释、空行、可选 `export ` 前缀、单双引号值）。 */
export function parseDotenvText(text: string): { entries: EnvEntryDraft[]; errors: DotenvParseError[] } {
  const entries: EnvEntryDraft[] = [];
  const errors: DotenvParseError[] = [];
  const seen = new Set<string>();
  const lines = text.split(/\r?\n/);

  lines.forEach((rawLine, idx) => {
    const lineNumber = idx + 1;
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) return;

    const body = trimmed.replace(/^export\s+/, '');
    const eqIndex = body.indexOf('=');
    if (eqIndex === -1) {
      errors.push({
        line: lineNumber,
        message: bi(`第 ${lineNumber} 行缺少「=」分隔符`, `Line ${lineNumber} is missing "="`)
      });
      return;
    }

    const key = body.slice(0, eqIndex).trim();
    if (!key || !isValidAgentEnvKey(key)) {
      errors.push({
        line: lineNumber,
        message: bi(
          `第 ${lineNumber} 行变量名不合法（仅允许字母、数字与下划线，且不能以数字开头）：${key || '(空)'}`,
          `Line ${lineNumber}: invalid variable name "${key || '(empty)'}"`
        )
      });
      return;
    }
    if (seen.has(key)) {
      errors.push({
        line: lineNumber,
        message: bi(`第 ${lineNumber} 行存在重复的变量名：${key}`, `Line ${lineNumber}: duplicate variable "${key}"`)
      });
      return;
    }
    seen.add(key);

    const rawVal = body.slice(eqIndex + 1).trim();
    let value = rawVal;
    if (rawVal.length >= 2 && rawVal.startsWith('"') && rawVal.endsWith('"')) {
      value = unescapeDoubleQuoted(rawVal.slice(1, -1));
    } else if (rawVal.length >= 2 && rawVal.startsWith("'") && rawVal.endsWith("'")) {
      value = rawVal.slice(1, -1);
    }

    if (value.includes('\0')) {
      errors.push({
        line: lineNumber,
        message: bi(`第 ${lineNumber} 行变量值不能包含空字符`, `Line ${lineNumber}: value cannot contain NUL characters`)
      });
      return;
    }

    entries.push(createEnvEntry(key, value));
  });

  return { entries, errors };
}

/** 将单行参数字符串按空白与基础引号拆分为 argv 数组。 */
export function parseAgentArgs(raw?: string): string[] {
  const input = (raw ?? '').trim();
  if (!input) return [];
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaping = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (escaping) current += '\\';
  if (current.length > 0) tokens.push(current);
  return tokens;
}

/** 将 argv 数组序列化回单行输入框文本。 */
export function formatAgentArgs(args?: string[]): string {
  if (!args?.length) return '';
  return args.map(arg => (/[\s"'\\]/.test(arg) ? `"${arg.replace(/(["\\])/g, '\\$1')}"` : arg)).join(' ');
}

function commandBasename(rawCommand: string): string {
  const trimmed = rawCommand.trim();
  if (!trimmed) return '';
  const parts = trimmed.split(/[\\/]/);
  return (parts[parts.length - 1] ?? '').replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
}

interface KnownCliRule {
  builtinId: string;
  builtinName: string;
  requiredFlag?: string;
  acceptedFlags?: string[];
  usesBundledBridge?: boolean;
}

const KNOWN_BUILTIN_CLI_RULES: Record<string, KnownCliRule> = {
  agy: { builtinId: 'antigravity', builtinName: 'Google Antigravity', requiredFlag: 'acp', acceptedFlags: ['acp'] },
  antigravity: { builtinId: 'antigravity', builtinName: 'Google Antigravity', requiredFlag: 'acp', acceptedFlags: ['acp'] },
  gemini: { builtinId: 'gemini', builtinName: 'Gemini', requiredFlag: '--acp', acceptedFlags: ['--acp', '--experimental-acp'] },
  copilot: { builtinId: 'copilot', builtinName: 'GitHub Copilot', requiredFlag: '--acp', acceptedFlags: ['--acp'] },
  qodercli: { builtinId: 'qoder', builtinName: 'Qoder', requiredFlag: '--acp', acceptedFlags: ['--acp'] },
  'cursor-agent': { builtinId: 'cursor', builtinName: 'Cursor Agent', requiredFlag: 'acp', acceptedFlags: ['acp'] },
  opencode: { builtinId: 'opencode', builtinName: 'OpenCode', requiredFlag: 'acp', acceptedFlags: ['acp'] },
  kimi: { builtinId: 'kimi', builtinName: 'Kimi', requiredFlag: 'acp', acceptedFlags: ['acp'] },
  qwen: { builtinId: 'qwen', builtinName: 'Qwen Code', requiredFlag: '--acp', acceptedFlags: ['--acp', '--experimental-acp'] },
  claude: { builtinId: 'claude', builtinName: 'Claude Code', usesBundledBridge: true },
  codex: { builtinId: 'codex', builtinName: 'Codex', usesBundledBridge: true }
};

/**
 * 识别用户在自定义 Agent 表单中输入的已知内置 CLI（如裸 `agy` 漏填 `acp`），
 * 优先引导点击「重新扫描本机 CLI」或一键补全必需的 ACP 参数，避免保存成无法握手的残缺配置。
 */
export function detectKnownCliLaunchHint(command: string, argsRaw = ''): KnownCliLaunchHint | undefined {
  const trimmedCommand = command.trim();
  if (!trimmedCommand) return undefined;

  const commandTokens = parseAgentArgs(trimmedCommand);
  const firstToken = commandTokens[0] ?? trimmedCommand;
  const embeddedArgs = commandTokens.length > 1 ? commandTokens.slice(1) : [];
  const base = commandBasename(firstToken);
  const rule = KNOWN_BUILTIN_CLI_RULES[base];
  if (!rule) return undefined;

  if (embeddedArgs.length > 0 && rule.requiredFlag) {
    const mergedArgs = [...embeddedArgs, ...parseAgentArgs(argsRaw)];
    const hasFlag = (rule.acceptedFlags ?? [rule.requiredFlag]).some(flag => mergedArgs.includes(flag));
    const suggestedArgs = formatAgentArgs(hasFlag ? mergedArgs : [rule.requiredFlag, ...mergedArgs]);
    return {
      cli: base,
      builtinId: rule.builtinId,
      builtinName: rule.builtinName,
      suggestedCommand: firstToken,
      suggestedArgs,
      message: bi(
        `「${rule.builtinName}」属于内置 Agent，建议先点击「重新扫描本机 CLI」自动发现；若需手动配置，请将命令与参数拆开（命令填 ${firstToken}，参数填 ${suggestedArgs}）。`,
        `"${rule.builtinName}" is a built-in Agent — click "Rescan local CLIs" first. To configure manually, split command (${firstToken}) and args (${suggestedArgs}).`
      )
    };
  }

  if (rule.usesBundledBridge) {
    return {
      cli: base,
      builtinId: rule.builtinId,
      builtinName: rule.builtinName,
      message: bi(
        `「${rule.builtinName}」（${base}）需要通过内置 ACP 桥接启动，直接填写裸命令无法完成 ACP 握手。请点击「重新扫描本机 CLI」自动添加为内置 Agent。`,
        `"${rule.builtinName}" (${base}) requires its bundled ACP bridge and cannot speak ACP directly as a bare command. Click "Rescan local CLIs" to add it as a built-in Agent.`
      )
    };
  }

  const parsedArgs = parseAgentArgs(argsRaw);
  const accepted = rule.acceptedFlags ?? (rule.requiredFlag ? [rule.requiredFlag] : []);
  if (rule.requiredFlag && !accepted.some(flag => parsedArgs.includes(flag))) {
    const nextArgs = formatAgentArgs([rule.requiredFlag, ...parsedArgs]);
    return {
      cli: base,
      builtinId: rule.builtinId,
      builtinName: rule.builtinName,
      suggestedArgs: nextArgs,
      message: bi(
        `检测到内置支持的 ${rule.builtinName} CLI（${base}），ACP 模式需要参数「${rule.requiredFlag}」。建议先点击「重新扫描本机 CLI」自动发现，或一键补全启动参数。`,
        `Detected built-in ${rule.builtinName} CLI (${base}), which requires "${rule.requiredFlag}" for ACP mode. Click "Rescan local CLIs" first, or apply the launch args below.`
      )
    };
  }

  return undefined;
}

export function mergeExtraModelsInput(
  existing: ReadonlyArray<string> = [],
  rawInput: string
): { models: string[]; added: string[]; duplicates: string[] } {
  const current = normalizeAgentExtraModels(existing);
  const seen = new Set(current);
  const parsed = parseAgentExtraModelsInput(rawInput);
  const added: string[] = [];
  const duplicates: string[] = [];
  for (const id of parsed) {
    if (seen.has(id)) {
      duplicates.push(id);
    } else {
      seen.add(id);
      added.push(id);
    }
  }
  return {
    models: added.length ? [...current, ...added] : current,
    added,
    duplicates
  };
}

export function formatExtraModelsText(models?: ReadonlyArray<string>): string {
  return normalizeAgentExtraModels(models).join('\n');
}

export function validateAgentModel(model?: string): string | undefined {
  const trimmed = (model ?? '').trim();
  if (!trimmed) return undefined;
  if (!isValidAgentExtraModelId(trimmed)) {
    return bi('默认模型 ID 不能包含控制字符', 'Default model ID cannot contain control characters');
  }
  return undefined;
}

/**
 * 结合最新模型探测结果与当前草稿里的 `extraModels`，判定表单中的默认 `model` 是否有效，
 * 并给出可供一键切换的推荐可用模型。
 */
export function evaluateAgentModelAvailability({
  configuredModel,
  discovered,
  extraModels
}: {
  configuredModel?: string;
  discovered?: {
    models: Array<{ id: string; name: string; displayId?: string }>;
    defaultModel?: string;
    source?: 'acp' | 'cli' | 'agent';
    warning?: string;
  };
  extraModels?: ReadonlyArray<string>;
}): AgentModelAvailabilityState {
  const trimmed = (configuredModel ?? '').trim();
  const normalizedExtras = normalizeAgentExtraModels(extraModels);
  const availableModels: Array<{ id: string; name: string; displayId?: string }> = [];
  const seen = new Set<string>();
  for (const item of discovered?.models ?? []) {
    const id = item.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const displayId = item.displayId || formatModelDisplayId(id);
    availableModels.push({
      id,
      name: item.name?.trim() || displayId,
      ...(displayId !== id ? { displayId } : {})
    });
  }
  for (const extraId of normalizedExtras) {
    if (seen.has(extraId)) continue;
    seen.add(extraId);
    const displayId = formatModelDisplayId(extraId);
    availableModels.push({
      id: extraId,
      name: displayId,
      ...(displayId !== extraId ? { displayId } : {})
    });
  }

  const hasVerifiedCatalog = Boolean(
    discovered
    && !discovered.warning
    && (discovered.source === 'acp' || discovered.source === 'cli')
    && discovered.models.length > 0
  );
  const availableIds = [...seen];
  const matchesAvailable = Boolean(trimmed && (seen.has(trimmed) || resolveAdvertisedModelValue(trimmed, availableIds)));
  const isUnavailable = Boolean(trimmed && hasVerifiedCatalog && !matchesAvailable);
  const rawDefault = discovered?.defaultModel?.trim() || undefined;
  const runtimeDefaultModel = rawDefault && (!discovered?.warning || seen.has(rawDefault))
    ? rawDefault
    : undefined;
  const suggestedModel = isUnavailable
    ? (
        (runtimeDefaultModel && runtimeDefaultModel !== trimmed && seen.has(runtimeDefaultModel))
          ? runtimeDefaultModel
          : availableModels.find(item => item.id !== trimmed)?.id
      )
    : undefined;

  return {
    configuredModel: trimmed,
    isUnavailable,
    availableModels,
    ...(suggestedModel ? { suggestedModel } : {}),
    ...(runtimeDefaultModel ? { runtimeDefaultModel } : {}),
    ...(discovered?.warning ? { probeWarning: discovered.warning } : {})
  };
}

export function validateExtraModels(models: ReadonlyArray<string> = []): string | undefined {
  for (const raw of models) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (!isValidAgentExtraModelId(trimmed)) {
      return bi('模型 ID 不能包含控制字符', 'Model ID cannot contain control characters');
    }
  }
  return undefined;
}

export function parseAgentTimeoutInput(raw?: string): number | undefined {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) return undefined;
  return parsed;
}

export function validateAgentTimeoutField(
  raw: string | undefined,
  custom: boolean | undefined,
  kind: 'model' | 'tool'
): string | undefined {
  if (!custom) return undefined;
  const trimmed = (raw ?? '').trim();
  const labelZh = kind === 'model' ? '等待模型响应超时' : '工具执行超时';
  const labelEn = kind === 'model' ? 'Model response timeout' : 'Tool execution timeout';
  if (!trimmed) {
    return bi(
      `请填写${labelZh}（${AGENT_TIMEOUT_MIN_SECONDS}–${AGENT_TIMEOUT_MAX_SECONDS} 秒）`,
      `Enter ${labelEn.toLowerCase()} (${AGENT_TIMEOUT_MIN_SECONDS}–${AGENT_TIMEOUT_MAX_SECONDS}s)`
    );
  }
  const parsed = parseAgentTimeoutInput(trimmed);
  if (parsed === undefined) {
    return bi(
      `${labelZh}需为整数秒（${AGENT_TIMEOUT_MIN_SECONDS}–${AGENT_TIMEOUT_MAX_SECONDS}）`,
      `${labelEn} must be a whole number of seconds (${AGENT_TIMEOUT_MIN_SECONDS}–${AGENT_TIMEOUT_MAX_SECONDS})`
    );
  }
  if (!isValidAgentTimeoutSeconds(parsed)) {
    return bi(
      `${labelZh}需在 ${AGENT_TIMEOUT_MIN_SECONDS}–${AGENT_TIMEOUT_MAX_SECONDS} 秒之间`,
      `${labelEn} must be between ${AGENT_TIMEOUT_MIN_SECONDS} and ${AGENT_TIMEOUT_MAX_SECONDS} seconds`
    );
  }
  return undefined;
}

/** 计算 Agent 未显式覆写超时时的真实生效基准值（秒）。 */
export function resolveAgentTimeoutDefaults(
  agent?: Pick<Agent, 'timeout' | 'builtin' | 'env' | 'defaultEnv' | 'userEnv'>,
  envEntries?: EnvEntryDraft[],
  currentModelSeconds?: number
): AgentTimeoutDefaults {
  const defaultEnv = agent?.builtin ? (agent.defaultEnv ?? {}) : {};
  const userEnv = envEntries !== undefined
    ? entriesToEnvRecord(envEntries)
    : (agent ? resolveAgentEnvLayers(agent).userEnv : {});
  const effectiveEnv = mergeAgentEnv(defaultEnv, userEnv);
  const envOverrides = parseAgentTimeoutEnvOverrides(effectiveEnv);
  const fallbackModel = agent && Number.isFinite(agent.timeout) && agent.timeout > 0
    ? Math.round(agent.timeout)
    : DEFAULT_AGENT_MODEL_TIMEOUT_SECONDS;
  const baseModelSeconds = envOverrides.modelTimeoutSeconds ?? fallbackModel;
  const effectiveModelForTool = currentModelSeconds !== undefined && Number.isFinite(currentModelSeconds) && currentModelSeconds > 0
    ? currentModelSeconds
    : baseModelSeconds;
  const baseToolSeconds = envOverrides.toolTimeoutSeconds
    ?? Math.max(effectiveModelForTool, DEFAULT_AGENT_TOOL_TIMEOUT_SECONDS);
  const relaxesWithReasoningEffort = envOverrides.modelTimeoutSeconds === undefined
    && fallbackModel === DEFAULT_AGENT_MODEL_TIMEOUT_SECONDS;
  return {
    baseModelSeconds,
    baseToolSeconds,
    ...(envOverrides.modelTimeoutSeconds !== undefined ? { envModelSeconds: envOverrides.modelTimeoutSeconds } : {}),
    ...(envOverrides.toolTimeoutSeconds !== undefined ? { envToolSeconds: envOverrides.toolTimeoutSeconds } : {}),
    relaxesWithReasoningEffort
  };
}

export function agentToDraft(agent?: Agent): AgentFormDraft {
  const userEnv = agent ? resolveAgentEnvLayers(agent).userEnv : {};
  const hasCustomModelTimeout = typeof agent?.modelTimeout === 'number'
    && Number.isFinite(agent.modelTimeout)
    && agent.modelTimeout > 0;
  const hasCustomToolTimeout = typeof agent?.toolTimeout === 'number'
    && Number.isFinite(agent.toolTimeout)
    && agent.toolTimeout > 0;
  const defaults = resolveAgentTimeoutDefaults(
    agent,
    undefined,
    hasCustomModelTimeout ? Math.round(agent!.modelTimeout!) : undefined
  );
  return {
    name: agent?.name ?? '',
    command: agent?.command ?? '',
    args: formatAgentArgs(agent?.args),
    cwd: agent?.cwd ?? '',
    model: agent?.model ?? '',
    envEntries: envRecordToEntries(userEnv),
    extraModels: normalizeAgentExtraModels(agent?.extraModels),
    modelTimeout: String(hasCustomModelTimeout ? Math.round(agent!.modelTimeout!) : defaults.baseModelSeconds),
    modelTimeoutCustom: hasCustomModelTimeout,
    toolTimeout: String(hasCustomToolTimeout ? Math.round(agent!.toolTimeout!) : defaults.baseToolSeconds),
    toolTimeoutCustom: hasCustomToolTimeout
  };
}

export function newAgentDraft(): AgentFormDraft {
  return agentToDraft(undefined);
}

/**
 * 从名称派生 id：转小写、非字母数字压成连字符、去掉首尾连字符。
 *
 * 派生结果必须过 idPattern——非 ASCII 名称（比如纯中文）会被压成空串，
 * 那种情况由调用方补一个兜底值，这里只负责保证「有字符时」的形态。
 */
export function nameToId(name: string): string {
  const slug = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return idPattern.test(slug) ? slug : '';
}

/**
 * 挑一个不与现有 id 冲突的 id：重名时依次加 -2、-3……
 *
 * 不做静默覆盖：同名的两个自定义 Agent 若能共用 id，保存第二个会顶掉第一个的配置。
 */
export function uniqueAgentId(name: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const base = nameToId(name) || 'agent';
  if (!used.has(base)) return base;
  for (let suffix = 2; ; suffix++) {
    const candidate = `${base}-${suffix}`;
    if (!used.has(candidate)) return candidate;
  }
}

export function validateDraft(draft: AgentFormDraft, options: { builtin?: boolean } = {}): FormError[] {
  const errors: FormError[] = [];
  if (!options.builtin) {
    if (!draft.name.trim()) errors.push({ field: 'name', message: bi('名称不能为空', 'Name is required') });
    if (!draft.command.trim()) errors.push({ field: 'command', message: bi('启动命令不能为空', 'Launch command is required') });
  }
  const modelError = validateAgentModel(draft.model);
  if (modelError) {
    errors.push({ field: 'model', message: modelError });
  }
  const modelTimeoutError = validateAgentTimeoutField(draft.modelTimeout, draft.modelTimeoutCustom, 'model');
  if (modelTimeoutError) {
    errors.push({ field: 'modelTimeout', message: modelTimeoutError });
  }
  const toolTimeoutError = validateAgentTimeoutField(draft.toolTimeout, draft.toolTimeoutCustom, 'tool');
  if (toolTimeoutError) {
    errors.push({ field: 'toolTimeout', message: toolTimeoutError });
  }
  const envErrors = validateEnvEntries(draft.envEntries);
  if (envErrors.length) {
    errors.push({ field: 'envEntries', message: envErrors[0]!.message });
  }
  const extraModelsError = validateExtraModels(draft.extraModels);
  if (extraModelsError) {
    errors.push({ field: 'extraModels', message: extraModelsError });
  }
  return errors;
}

export function canSave(
  draft: AgentFormDraft,
  options: { builtin?: boolean; dotenvErrors?: DotenvParseError[] } = {}
): boolean {
  return validateDraft(draft, options).length === 0 && !(options.dotenvErrors?.length);
}

/**
 * 表单 → 创建自定义 Agent 的 API 提交体。
 */
export function draftToPayload(draft: AgentFormDraft) {
  const args = parseAgentArgs(draft.args);
  const model = draft.model?.trim() ?? '';
  const env = entriesToEnvRecord(draft.envEntries);
  const hasEnv = Object.keys(env).length > 0;
  const extraModels = normalizeAgentExtraModels(draft.extraModels);
  const modelTimeout = draft.modelTimeoutCustom ? parseAgentTimeoutInput(draft.modelTimeout) : undefined;
  const toolTimeout = draft.toolTimeoutCustom ? parseAgentTimeoutInput(draft.toolTimeout) : undefined;
  return {
    name: draft.name.trim(),
    command: draft.command.trim(),
    // 启动参数留空时不下发，让服务端 schema 默认值生效；填写时按 argv 数组传给服务端。
    ...(args.length ? { args } : {}),
    // 空字符串表示「跟随会话 cwd」，不下发这个键，避免把空串写成一个真实的空路径。
    ...(draft.cwd.trim() ? { cwd: draft.cwd.trim() } : {}),
    ...(model ? { model } : {}),
    ...(hasEnv ? { env, userEnv: env } : {}),
    ...(extraModels.length ? { extraModels } : {}),
    ...(modelTimeout !== undefined ? { modelTimeout } : {}),
    ...(toolTimeout !== undefined ? { toolTimeout } : {})
  };
}

/**
 * 表单 → 更新已有 Agent（含内置与自定义）的 `PUT /api/agents/:id` 提交体。
 *
 * - 内置 Agent：完整保留扫描得到的命令、参数、协议、版本、基础超时与 defaultEnv，支持修改或清空默认 model、modelTimeout/toolTimeout、更新 userEnv/env 与 extraModels。
 * - 自定义 Agent：提交表单编辑后的名称、命令、参数、工作目录、默认 model、超时覆写、环境变量与额外模型，并保留已有执行引擎等扩展配置。
 */
export function updateAgentPayload(selected: Agent, draft: AgentFormDraft) {
  const userEnv = entriesToEnvRecord(draft.envEntries);
  const nextModel = draft.model !== undefined
    ? draft.model.trim()
    : (selected.model?.trim() ?? '');
  const nextExtraModels = draft.extraModels !== undefined
    ? normalizeAgentExtraModels(draft.extraModels)
    : normalizeAgentExtraModels(selected.extraModels);
  const nextModelTimeout = draft.modelTimeoutCustom !== undefined
    ? (draft.modelTimeoutCustom ? parseAgentTimeoutInput(draft.modelTimeout) : undefined)
    : selected.modelTimeout;
  const nextToolTimeout = draft.toolTimeoutCustom !== undefined
    ? (draft.toolTimeoutCustom ? parseAgentTimeoutInput(draft.toolTimeout) : undefined)
    : selected.toolTimeout;
  if (selected.builtin) {
    const defaultEnv = selected.defaultEnv ?? {};
    const {
      extraModels: _oldExtraModels,
      model: _oldModel,
      modelTimeout: _oldModelTimeout,
      toolTimeout: _oldToolTimeout,
      ...restBuiltin
    } = selected;
    return {
      ...restBuiltin,
      ...(nextModel ? { model: nextModel } : {}),
      userEnv,
      env: mergeAgentEnv(defaultEnv, userEnv),
      ...(nextExtraModels.length ? { extraModels: nextExtraModels } : {}),
      ...(nextModelTimeout !== undefined ? { modelTimeout: nextModelTimeout } : {}),
      ...(nextToolTimeout !== undefined ? { toolTimeout: nextToolTimeout } : {})
    };
  }
  const args = parseAgentArgs(draft.args);
  const cwd = draft.cwd.trim();
  const {
    cwd: _oldCwd,
    defaultEnv: _oldDefaultEnv,
    extraModels: _oldExtraModels,
    model: _oldModel,
    modelTimeout: _oldModelTimeout,
    toolTimeout: _oldToolTimeout,
    ...rest
  } = selected;
  return {
    ...rest,
    id: selected.id,
    name: draft.name.trim(),
    command: draft.command.trim(),
    args,
    ...(cwd ? { cwd } : {}),
    ...(nextModel ? { model: nextModel } : {}),
    userEnv,
    env: userEnv,
    ...(nextExtraModels.length ? { extraModels: nextExtraModels } : {}),
    ...(nextModelTimeout !== undefined ? { modelTimeout: nextModelTimeout } : {}),
    ...(nextToolTimeout !== undefined ? { toolTimeout: nextToolTimeout } : {})
  };
}
