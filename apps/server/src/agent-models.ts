import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { createAcpRuntime, createAgentRegistry, createRuntimeStore, type AcpRuntime, type AcpRuntimeEnsureInput, type AcpRuntimeHandle, type AcpRuntimeStatus } from 'acpx/runtime';
import { formatModelDisplayId, isCursorDesktopIdeCommand, isDesktopIdeLauncherCommand, type AgentConfig, type ExecutionEngineId } from '@agent-dock/agent-dock-shared';
import { buildAcpxSessionOptions, computeAgentExternalConfigFingerprint, isModelUnavailableError, parseUnadvertisedModelFallback, resolveAcpxAgentArgv, resolveModelAgainstAvailable } from '@agent-dock/agent-dock-acp-client';
import { antigravitySpawnEnv } from './antigravity-usage.js';

const run = promisify(execFile);
export const ACP_MODEL_PROBE_TIMEOUT_MS = 30_000;
export const ACP_MODEL_POSITIVE_CACHE_TTL_MS = 5 * 60_000;
/** 失败/超时结果负缓存 TTL（原 15s 过短易反复触发卡死探测，#26 提升至 90s）。 */
export const ACP_MODEL_NEGATIVE_CACHE_TTL_MS = 90_000;
/** 全局跨 Agent 并发冷探测上限，防止打开设置/连续切页拉起子进程风暴（#26）。 */
export const ACP_MODEL_PROBE_MAX_CONCURRENCY = 2;
/** 同一 Agent 连续超时达到阈值后开启熔断冷却窗口，期间直接回退上次成功缓存或备用列表。 */
export const ACP_MODEL_BREAKER_THRESHOLD = 2;
export const ACP_MODEL_BREAKER_COOLDOWN_MS = 120_000;
const ACP_PROBE_SHUTDOWN_TIMEOUT_MS = 5_000;

export interface AgentModel { id: string; name: string; displayId?: string }
export interface AgentModelsResult { models: AgentModel[]; defaultModel?: string; reasoningEfforts: AgentModel[]; defaultReasoningEffort?: string; source?: 'acp' | 'cli' | 'agent'; warning?: string }
export interface CliModelsDiscoveryResult {
  models: AgentModel[];
  defaultModel?: string;
  reasoningEfforts?: AgentModel[];
  defaultReasoningEffort?: string;
}

export class AgentModelProbeTimeoutError extends Error {
  constructor(readonly phase: 'ensureSession' | 'getStatus' | 'close', readonly timeoutMs: number) {
    super(`Agent model probe ${phase} timed out after ${timeoutMs}ms`);
    this.name = 'AgentModelProbeTimeoutError';
  }
}

export function agentModelProbeWarning(error: unknown): string {
  if (error instanceof AgentModelProbeTimeoutError) return 'Agent 配置读取超时，暂时使用备用信息，可重新读取。';
  if (isModelUnavailableError(error)) return '当前默认模型不被网关或 Agent 支持，未能读取可用模型列表，请清空或更换默认模型后重试。';
  const detail = error && typeof error === 'object' && 'data' in error ? (error as { data: unknown }).data : undefined;
  if (typeof detail === 'string' && detail.includes('failed to load configuration')) {
    return 'Agent 配置加载失败，请检查配置格式与 CLI 版本是否兼容后重新读取。';
  }
  return '未能通过 ACP 读取 Agent 配置，暂时使用备用信息，可重新读取。';
}

export async function withAgentModelProbeTimeout<T>(phase: AgentModelProbeTimeoutError['phase'], timeoutMs: number, operation: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new AgentModelProbeTimeoutError(phase, timeoutMs)), timeoutMs);
  });
  // 超时后若底层 operation 晚到拒绝，避免冒泡为 UnhandledPromiseRejection。
  void operation.catch(() => undefined);
  try { return await Promise.race([operation, timeout]); }
  finally { if (timer) clearTimeout(timer); }
}

class ProbeConcurrencyLimiter {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly maxConcurrency: number) {}

  async run<T>(task: () => Promise<T>, maxOverride?: number): Promise<T> {
    const limit = Math.max(1, maxOverride ?? this.maxConcurrency);
    if (this.active >= limit) {
      await new Promise<void>(resolve => this.queue.push(resolve));
    }
    this.active += 1;
    try {
      return await task();
    } finally {
      this.active -= 1;
      const next = this.queue.shift();
      if (next) next();
    }
  }

  resetForTests(): void {
    this.active = 0;
    this.queue.length = 0;
  }
}

const probeLimiter = new ProbeConcurrencyLimiter(ACP_MODEL_PROBE_MAX_CONCURRENCY);

interface CliCommandContext {
  agent?: AgentConfig;
  model?: string;
  env: NodeJS.ProcessEnv;
}

interface CliInvocationCandidate {
  command: string;
  args: string[];
}

interface CliCommandDefinition {
  command: string;
  aliases?: readonly string[];
  binaryNames?: readonly string[];
  args: string[];
  fallbackArgsList?: readonly (readonly string[])[];
  resolveInvocations?: (context: {
    agent?: AgentConfig;
    argsCandidates: ReadonlyArray<readonly string[]>;
  }) => CliInvocationCandidate[];
  parse(output: string, context: CliCommandContext): Promise<CliModelsDiscoveryResult> | CliModelsDiscoveryResult;
}

function stripYamlScalar(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const quoted = trimmed.match(/^(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)')(?:\s+#.*)?$/);
  if (quoted) {
    const inner = (quoted[1] !== undefined ? quoted[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\') : quoted[2] ?? '').trim();
    return inner || undefined;
  }
  const withoutComment = trimmed.replace(/\s+#.*$/, '').trim();
  return withoutComment || undefined;
}

/**
 * 从 OMP `config.yml` 中提取 `modelRoles.default` 与 `defaultThinkingLevel`（只读元数据，不触及凭据）。
 */
export function extractOmpConfigDefaults(yamlText: string): { defaultModel?: string; defaultReasoningEffort?: string } {
  let inModelRoles = false;
  let modelRolesIndent = -1;
  let defaultModel: string | undefined;
  let defaultReasoningEffort: string | undefined;
  for (const rawLine of yamlText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    if (inModelRoles) {
      if (indent <= modelRolesIndent) {
        inModelRoles = false;
      } else {
        const match = trimmed.match(/^default\s*:\s*(.+)$/);
        if (match && !defaultModel) {
          defaultModel = stripYamlScalar(match[1]!);
        }
        continue;
      }
    }
    if (indent === 0) {
      if (/^modelRoles\s*:\s*(#.*)?$/.test(trimmed)) {
        inModelRoles = true;
        modelRolesIndent = indent;
        continue;
      }
      const thinkingMatch = trimmed.match(/^defaultThinkingLevel\s*:\s*(.+)$/);
      if (thinkingMatch && !defaultReasoningEffort) {
        defaultReasoningEffort = stripYamlScalar(thinkingMatch[1]!);
      }
    }
  }
  return {
    ...(defaultModel ? { defaultModel } : {}),
    ...(defaultReasoningEffort ? { defaultReasoningEffort } : {})
  };
}

function expandHomeDir(raw: string, home: string): string {
  if (raw === '~') return home;
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return join(home, raw.slice(2));
  return raw;
}

async function readOmpConfigDefaults(env: NodeJS.ProcessEnv): Promise<{ defaultModel?: string; defaultReasoningEffort?: string }> {
  const home = env.HOME?.trim() || homedir();
  const rawAgentDir = env.OMP_AGENT_DIR?.trim() || env.PI_CODING_AGENT_DIR?.trim() || join(home, '.omp', 'agent');
  const agentDir = expandHomeDir(rawAgentDir, home);
  for (const filename of ['config.yml', 'config.yaml']) {
    try {
      const content = await readFile(join(agentDir, filename), 'utf8');
      return extractOmpConfigDefaults(content);
    } catch {
      // ignore missing config file
    }
  }
  return {};
}

interface ParsedOmpCatalog {
  models: AgentModel[];
  thinkingByKey: Map<string, AgentModel[]>;
}

function normalizeThinkingEfforts(raw: unknown): AgentModel[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const efforts: AgentModel[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    efforts.push({ id, name: id });
  }
  return efforts;
}

function tryParseOmpJson(output: string): unknown {
  const trimmed = output.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    // 某些旧版本或扩展可能在 stdout 前后输出日志行，按行倒序寻找 JSON 载体。
    const lines = trimmed.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]!.trim();
      if (!(line.startsWith('{') || line.startsWith('['))) continue;
      try {
        return JSON.parse(line);
      } catch { /* continue */ }
    }
    return undefined;
  }
}

export function parseOmpModelsOutput(output: string): ParsedOmpCatalog {
  const models: AgentModel[] = [];
  const seen = new Set<string>();
  const thinkingByKey = new Map<string, AgentModel[]>();

  const parsedJson = tryParseOmpJson(output);
  const items = Array.isArray(parsedJson)
    ? parsedJson
    : parsedJson && typeof parsedJson === 'object' && Array.isArray((parsedJson as { models?: unknown }).models)
      ? (parsedJson as { models: unknown[] }).models
      : undefined;

  if (items) {
    for (const raw of items) {
      if (!raw || typeof raw !== 'object') continue;
      const entry = raw as Record<string, unknown>;
      const kind = typeof entry.kind === 'string' ? entry.kind.trim().toLowerCase() : '';
      if (kind && kind !== 'chat') continue;
      const provider = typeof entry.provider === 'string' ? entry.provider.trim() : '';
      const rawId = typeof entry.id === 'string' ? entry.id.trim() : '';
      const selector = typeof entry.selector === 'string' ? entry.selector.trim() : '';
      const id = selector || (provider && rawId ? `${provider}/${rawId}` : rawId);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const name = (typeof entry.name === 'string' ? entry.name.trim() : '') || rawId || id;
      models.push({ id, name });
      const thinking = normalizeThinkingEfforts(entry.thinking);
      if (thinking.length) {
        thinkingByKey.set(id, thinking);
        if (rawId && !thinkingByKey.has(rawId)) thinkingByKey.set(rawId, thinking);
      }
    }
    return { models, thinkingByKey };
  }

  // 兜底：兼容未支持 --json 的旧版 `omp models` 分组表格输出。
  let currentProvider = '';
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const providerMatch = line.match(/^([^\s│┌├└─]+)\s+\(\d+\)$/);
    if (providerMatch) {
      currentProvider = providerMatch[1]!;
      continue;
    }
    if (!line.startsWith('│')) continue;
    const cols = line.split('│').slice(1, -1).map(col => col.trim());
    const rawId = cols[0];
    if (!rawId || rawId.toLowerCase() === 'model' || /^[-─]+$/.test(rawId)) continue;
    const id = currentProvider && !rawId.startsWith(`${currentProvider}/`) ? `${currentProvider}/${rawId}` : rawId;
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({ id, name: rawId });
    const rawThinking = cols[3];
    if (rawThinking && rawThinking !== '-' && rawThinking.toLowerCase() !== 'none') {
      const thinking = normalizeThinkingEfforts(rawThinking.split(','));
      if (thinking.length) {
        thinkingByKey.set(id, thinking);
        if (!thinkingByKey.has(rawId)) thinkingByKey.set(rawId, thinking);
      }
    }
  }
  return { models, thinkingByKey };
}

function lookupOmpThinking(thinkingByKey: Map<string, AgentModel[]>, modelId: string | undefined): AgentModel[] {
  if (!modelId) return [];
  const trimmed = modelId.trim();
  if (!trimmed) return [];
  const exact = thinkingByKey.get(trimmed);
  if (exact) return exact;
  const withoutSuffix = trimmed.replace(/:(off|minimal|low|medium|high|xhigh|max)$/i, '');
  if (withoutSuffix !== trimmed) {
    const stripped = thinkingByKey.get(withoutSuffix);
    if (stripped) return stripped;
  }
  const slashIdx = withoutSuffix.indexOf('/');
  if (slashIdx > 0) {
    const withoutProvider = withoutSuffix.slice(slashIdx + 1);
    const byRawId = thinkingByKey.get(withoutProvider);
    if (byRawId) return byRawId;
  }
  return [];
}

const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*m/g;

const ANTIGRAVITY_EFFORT_ORDER = new Map<string, number>([
  ['none', 0],
  ['off', 1],
  ['minimal', 2],
  ['low', 3],
  ['medium', 4],
  ['high', 5],
  ['xhigh', 6],
  ['max', 7]
]);

const ANTIGRAVITY_EFFORT_LABEL_MATCH = new Map<string, readonly string[]>([
  ['none', ['none']],
  ['off', ['off']],
  ['minimal', ['minimal', 'min']],
  ['low', ['low']],
  ['medium', ['medium', 'med']],
  ['high', ['high']],
  ['xhigh', ['xhigh', 'extra', 'extra high']],
  ['max', ['max']]
]);

export interface ParsedAntigravityModelsCatalog {
  models: AgentModel[];
  effortsByModel: Map<string, AgentModel[]>;
}

/**
 * 解析 `agy models` 输出：
 * - 清理终端 spinner 回车覆盖（`\r`）与 ANSI 转义序列；
 * - 通用地将 `<base>-<effort>` + `<Name> (<Effort>)`（如 `gemini-helium-xhigh` / `Gemini Helium (XHigh)`、
 *   `gemini-4-neon-high`、`claude-opus-5-5-low` 以及未来任意新家族模型）收敛为规范基础模型 + 思考深度列表；
 * - 对非思考深度后缀（如 `gemini-pro-orchestrator-neon` / `Orchestrator (Neon)`）原样保留。
 */
export function parseAntigravityModelsOutput(output: string): ParsedAntigravityModelsCatalog {
  const models: AgentModel[] = [];
  const seenModels = new Set<string>();
  const effortsByModel = new Map<string, AgentModel[]>();
  const effortSeenByModel = new Map<string, Set<string>>();
  const cleaned = output.replace(ANSI_ESCAPE_RE, '');

  for (const rawLine of cleaned.split('\n')) {
    const visible = (rawLine.split('\r').pop() ?? '').trim();
    if (!visible || /^fetching\b/i.test(visible)) continue;
    const match = visible.match(/^([a-z0-9][a-z0-9._:/-]*)\s{2,}(.+)$/i);
    if (!match) continue;
    const rawId = match[1]!.trim();
    const rawName = match[2]!.trim();
    if (!rawId || !rawName) continue;

    let baseId = rawId;
    let baseName = rawName;
    let effortEntry: AgentModel | undefined;

    const idSuffix = rawId.match(/^(.+)-([a-z0-9_]+)$/i);
    const nameSuffix = rawName.match(/^(.+?)\s*\(([^()]+)\)$/);
    if (idSuffix && nameSuffix) {
      const candidateEffort = idSuffix[2]!.toLowerCase();
      const acceptedLabels = ANTIGRAVITY_EFFORT_LABEL_MATCH.get(candidateEffort);
      const labelText = nameSuffix[2]!.trim();
      if (acceptedLabels?.includes(labelText.toLowerCase())) {
        baseId = idSuffix[1]!.trim();
        baseName = nameSuffix[1]!.trim() || baseId;
        effortEntry = { id: candidateEffort, name: labelText };
      }
    }

    if (!seenModels.has(baseId)) {
      seenModels.add(baseId);
      models.push({ id: baseId, name: baseName });
    }
    if (effortEntry) {
      let effortSet = effortSeenByModel.get(baseId);
      if (!effortSet) {
        effortSet = new Set<string>();
        effortSeenByModel.set(baseId, effortSet);
      }
      if (!effortSet.has(effortEntry.id)) {
        effortSet.add(effortEntry.id);
        const list = effortsByModel.get(baseId) ?? [];
        list.push(effortEntry);
        effortsByModel.set(baseId, list);
      }
    }
  }

  for (const list of effortsByModel.values()) {
    list.sort((left, right) => (ANTIGRAVITY_EFFORT_ORDER.get(left.id) ?? 99) - (ANTIGRAVITY_EFFORT_ORDER.get(right.id) ?? 99));
  }

  return { models, effortsByModel };
}

export function parseCursorModelsOutput(output: string): CliModelsDiscoveryResult {
  const models: AgentModel[] = [];
  const seen = new Set<string>();
  let defaultModel: string | undefined;
  const cleaned = output.replace(ANSI_ESCAPE_RE, '');
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^(\S+)\s+-\s+(.+)$/);
    if (!match) continue;
    const id = match[1]!;
    if (seen.has(id)) continue;
    seen.add(id);
    const rawName = match[2]!.trim();
    const isDefault = /\((?:current,\s*default|default)\)$/i.test(rawName);
    const name = rawName
      .replace(/\s+\((?:current,\s*default|default|current)\)$/i, '')
      .replace(/[\u200B-\u200D\uFEFF]+$/g, '')
      .trim() || id;
    models.push({ id, name });
    if (isDefault && !defaultModel) {
      defaultModel = id;
    }
  }
  return {
    models,
    ...(defaultModel ? { defaultModel } : {})
  };
}

export function resolveCursorCliInvocations(
  agent: AgentConfig | undefined,
  argsCandidates: ReadonlyArray<readonly string[]>
): CliInvocationCandidate[] {
  const rawCommand = agent?.command?.trim();
  const base = normalizedCommandBase(rawCommand);
  const hasPathSeparator = Boolean(rawCommand && (rawCommand.includes('/') || rawCommand.includes('\\')));
  const isGenericOrAcp = !base
    || GENERIC_RUNTIME_BASENAMES.has(base)
    || /acp$/i.test(base)
    || /acp\.(m?js|cjs)$/i.test(rawCommand ?? '');

  const commands: Array<{ command: string; prefixArgs: string[] }> = [];
  // 彻底禁止调用任何桌面 Cursor IDE 启动器（`cursor`、`/usr/local/bin/cursor`、`*Cursor.app*`），
  // 即使带 `agent` 子命令在 macOS 上仍可能通过 `open -a Cursor.app` 拉起 GUI 抢焦点；统一只使用 `cursor-agent`
  // （或用户显式配置的非桌面包装命令，如 `~/.local/bin/agent`）。
  if (rawCommand && !isGenericOrAcp && !isCursorDesktopIdeCommand(rawCommand) && (hasPathSeparator || base === 'cursor-agent' || base === 'agent')) {
    commands.push({ command: rawCommand, prefixArgs: [] });
  }
  commands.push({ command: 'cursor-agent', prefixArgs: [] });

  const invocations: CliInvocationCandidate[] = [];
  const seen = new Set<string>();
  for (const { command, prefixArgs } of commands) {
    for (const candidateArgs of argsCandidates) {
      const args = [...prefixArgs, ...candidateArgs];
      const key = `${command}\0${args.join('\0')}`;
      if (seen.has(key)) continue;
      seen.add(key);
      invocations.push({ command, args });
    }
  }
  return invocations;
}

const cliCommands: Record<string, CliCommandDefinition> = {
  antigravity: {
    command: 'agy',
    aliases: ['agy'],
    binaryNames: ['agy', 'antigravity'],
    args: ['models'],
    parse: (output, context) => {
      const parsed = parseAntigravityModelsOutput(output);
      if (!parsed.models.length) return { models: [] };
      const rawTarget = context.model || context.agent?.model || parsed.models[0]?.id;
      const modelIds = parsed.models.map(item => item.id);
      const resolvedTarget = rawTarget
        ? (resolveModelAgainstAvailable(rawTarget, modelIds)?.model ?? rawTarget)
        : parsed.models[0]?.id;
      const reasoningEfforts = (resolvedTarget ? parsed.effortsByModel.get(resolvedTarget) : undefined) ?? [];
      return {
        models: parsed.models,
        ...(parsed.models[0]?.id ? { defaultModel: parsed.models[0].id } : {}),
        ...(reasoningEfforts.length ? { reasoningEfforts } : {})
      };
    }
  },
  cursor: {
    command: 'cursor-agent',
    aliases: ['cursor-agent'],
    binaryNames: ['cursor-agent'],
    args: ['--list-models'],
    fallbackArgsList: [['models']],
    resolveInvocations: ({ agent, argsCandidates }) => resolveCursorCliInvocations(agent, argsCandidates),
    parse: output => parseCursorModelsOutput(output)
  },
  trae: {
    command: 'traecli',
    binaryNames: ['traecli'],
    args: ['models'],
    parse: output => ({ models: parseModelIds(output) })
  },
  opencode: {
    command: 'opencode',
    binaryNames: ['opencode'],
    args: ['models'],
    parse: output => ({ models: parseModelIds(output) })
  },
  pi: {
    command: 'pi',
    binaryNames: ['pi'],
    args: ['--list-models'],
    parse: output => ({
      models: output.split(/\r?\n/).slice(1).flatMap(line => {
        const match = line.trim().match(/^(\S+)\s+(\S+)\s+/);
        return match ? [{ id: `${match[1]}/${match[2]}`, name: match[2]! }] : [];
      })
    })
  },
  omp: {
    command: 'omp',
    aliases: ['oh-my-pi'],
    binaryNames: ['omp'],
    // 优先加 --no-extensions 避免加载重型扩展导致 10s+ 阻塞；若返回空或旧版不支持该标志则回退完整调用。
    args: ['models', '--json', '--no-extensions'],
    fallbackArgsList: [['models', '--json'], ['models']],
    parse: async (output, context) => {
      const parsed = parseOmpModelsOutput(output);
      if (!parsed.models.length) return { models: [] };
      const defaults = await readOmpConfigDefaults(context.env);
      const effectiveDefaultModel = context.agent?.model || defaults.defaultModel;
      const targetModel = context.model || effectiveDefaultModel || parsed.models[0]?.id;
      const reasoningEfforts = lookupOmpThinking(parsed.thinkingByKey, targetModel);
      const defaultReasoningEffort = defaults.defaultReasoningEffort
        && reasoningEfforts.some(effort => effort.id === defaults.defaultReasoningEffort)
        ? defaults.defaultReasoningEffort
        : undefined;
      return {
        models: parsed.models,
        ...(defaults.defaultModel ? { defaultModel: defaults.defaultModel } : {}),
        ...(reasoningEfforts.length ? { reasoningEfforts } : {}),
        ...(defaultReasoningEffort ? { defaultReasoningEffort } : {})
      };
    }
  }
};

const GENERIC_RUNTIME_BASENAMES = new Set(['node', 'bun', 'tsx', 'deno', 'npx', 'python', 'python3', 'sh', 'bash', 'zsh', 'env']);

function normalizedCommandBase(command: string | undefined): string | undefined {
  const trimmed = command?.trim();
  if (!trimmed) return undefined;
  return trimmed.split(/[\\/]/).pop()?.replace(/\.(exe|cmd|bat|mjs|cjs|js|sh)$/i, '').toLowerCase() || undefined;
}

function resolveCliCommandDefinition(agentId: string, agent?: AgentConfig): CliCommandDefinition | undefined {
  const lowerId = agentId.trim().toLowerCase();
  if (cliCommands[lowerId]) return cliCommands[lowerId];
  for (const definition of Object.values(cliCommands)) {
    if (definition.aliases?.includes(lowerId)) return definition;
  }
  const cmdBase = normalizedCommandBase(agent?.command);
  if (cmdBase) {
    if (cliCommands[cmdBase]) return cliCommands[cmdBase];
    for (const definition of Object.values(cliCommands)) {
      if (definition.command.toLowerCase() === cmdBase || definition.binaryNames?.includes(cmdBase)) {
        return definition;
      }
    }
  }
  return undefined;
}

function resolveCliExecutable(definition: CliCommandDefinition, agent?: AgentConfig): string {
  const rawCommand = agent?.command?.trim();
  if (!rawCommand) return definition.command;
  const targetAgentId = definition.command === 'cursor-agent' ? 'cursor' : agent?.id;
  if (isDesktopIdeLauncherCommand(targetAgentId, rawCommand) || isCursorDesktopIdeCommand(rawCommand)) {
    return definition.command;
  }
  const base = normalizedCommandBase(rawCommand);
  if (!base || GENERIC_RUNTIME_BASENAMES.has(base) || /acp$/i.test(base) || /acp\.(m?js|cjs)$/i.test(rawCommand)) {
    return definition.command;
  }
  const hasPathSeparator = rawCommand.includes('/') || rawCommand.includes('\\');
  if (hasPathSeparator || base === definition.command.toLowerCase() || definition.binaryNames?.includes(base)) {
    return rawCommand;
  }
  return definition.command;
}

function parseModelIds(output: string): AgentModel[] {
  return output.split(/\r?\n/).map(line => line.trim()).filter(line => line && !/\s/.test(line) && !line.startsWith('[')).map(id => ({ id, name: id }));
}

function buildAgentModel(rawId: string, rawName?: string): AgentModel {
  const id = rawId.trim();
  const decodedDisplayId = formatModelDisplayId(id);
  const hasOpaqueId = decodedDisplayId !== id;
  const trimmedName = rawName?.trim();
  const name = trimmedName && trimmedName !== id
    ? formatModelDisplayId(trimmedName)
    : decodedDisplayId;
  return {
    id,
    name,
    ...(hasOpaqueId ? { displayId: decodedDisplayId } : {})
  };
}

function collectOptionLabelMap(option: Record<string, any> | undefined): Map<string, string> {
  const names = new Map<string, string>();
  const add = (entry: any) => {
    // 同一 model id 可能带多个别名（如 "xxx[1M]" 与 "xxx"）。保留首个名称，
    // 后续同 id 项不得覆盖，否则列表里的名字会随探测顺序漂移。
    if (typeof entry?.value === 'string' && entry.value.trim() && !names.has(entry.value)) {
      const value = entry.value;
      const rawName = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : undefined;
      names.set(value, rawName && rawName !== value ? formatModelDisplayId(rawName) : formatModelDisplayId(value));
    }
  };
  for (const item of Array.isArray(option?.options) ? option.options : []) {
    if (typeof item?.value === 'string') {
      add(item);
    } else if (Array.isArray(item?.options)) {
      for (const nested of item.options) add(nested);
    }
  }
  return names;
}

export function modelsFromAcpStatus(status: AcpRuntimeStatus | undefined): AgentModelsResult | undefined {
  if (!status) return undefined;
  const configOptions = Array.isArray(status.details?.configOptions) ? status.details.configOptions as Array<Record<string, any>> : [];
  const modelOption = configOptions.find(option => option.id === 'model' || option.category === 'model');
  const reasoningOption = configOptions.find(option => option.category === 'thought_level' || option.id === 'reasoning_effort' || option.id === 'effort');
  const names = collectOptionLabelMap(modelOption);
  const reasoningEfforts = (Array.isArray(reasoningOption?.options) ? reasoningOption.options : []).flatMap((option: any) => typeof option?.value === 'string' ? [{ id: option.value, name: typeof option.name === 'string' ? option.name : option.value }] : []);
  // 当 ACP 通过 configOptions 上报模型目录时，configOptions.model 才是 set_config_option 真正接受的权威列表
  // （避免某些 Agent 同时在 legacy models.availableModels 返回带 effort 后缀的 ID 导致下拉与切换口径不一致）；
  // 无 configOptions 模型项时退回 status.models.availableModelIds。
  const ids = [...new Set(names.size > 0 ? [...names.keys()] : (status.models?.availableModelIds ?? []))];
  const currentModelId = (typeof modelOption?.currentValue === 'string' && modelOption.currentValue.trim())
    ? modelOption.currentValue.trim()
    : status.models?.currentModelId;
  if (!ids.length && !currentModelId && !reasoningEfforts.length) return undefined;
  return {
    models: ids.map(id => buildAgentModel(id, names.get(id))),
    ...(currentModelId ? { defaultModel: currentModelId } : {}),
    reasoningEfforts,
    ...(typeof reasoningOption?.currentValue === 'string' ? { defaultReasoningEffort: reasoningOption.currentValue } : {}),
    source: 'acp'
  };
}

export async function shutdownProbeRuntime(runtime: AcpRuntime, timeoutMs = ACP_PROBE_SHUTDOWN_TIMEOUT_MS): Promise<void> {
  if (typeof runtime.shutdown !== 'function') return;
  await withAgentModelProbeTimeout('close', timeoutMs, Promise.resolve(runtime.shutdown())).catch(() => undefined);
}

export async function probeModelsThroughAcpRuntime(runtime: AcpRuntime, input: AcpRuntimeEnsureInput, timeoutMs = ACP_MODEL_PROBE_TIMEOUT_MS): Promise<AgentModelsResult | undefined> {
  let handle: AcpRuntimeHandle | undefined;
  let abandoned = false;
  const close = (target: AcpRuntimeHandle) => withAgentModelProbeTimeout('close', Math.min(timeoutMs, ACP_PROBE_SHUTDOWN_TIMEOUT_MS),
    runtime.close({ handle: target, reason: 'AgentDock model discovery', discardPersistentState: true })).catch(() => undefined);
  const pending = runtime.ensureSession(input);
  // A Promise timeout does not cancel its operation. A late successful ensure
  // must still close its child, even after the HTTP request has returned.
  void pending.then(result => { if (abandoned) return close(result); }, () => undefined);
  try {
    handle = await withAgentModelProbeTimeout('ensureSession', timeoutMs, pending);
    const status = runtime.getStatus
      ? await withAgentModelProbeTimeout('getStatus', timeoutMs, Promise.resolve(runtime.getStatus({ handle })))
      : undefined;
    return modelsFromAcpStatus(status);
  } finally {
    abandoned = true;
    if (handle) await close(handle);
    // 无论 ensureSession 是否超时未返回 handle，显式关闭整个临时 probe runtime，
    // 立即终止其持有的子进程连接，避免删掉 stateDir 后留下孤儿子进程（#26）。
    await shutdownProbeRuntime(runtime, Math.min(timeoutMs, ACP_PROBE_SHUTDOWN_TIMEOUT_MS));
  }
}

async function probeAcpOnce(agent: AgentConfig, model?: string): Promise<AgentModelsResult | undefined> {
  const targetModel = model ?? agent.model;
  const stateDir = await mkdtemp(join(tmpdir(), 'agentdock-models-'));
  const runtime = createAcpRuntime({
    cwd: agent.cwd ?? process.cwd(),
    sessionStore: createRuntimeStore({ stateDir }),
    agentRegistry: createAgentRegistry({ overrides: { [agent.id]: resolveAcpxAgentArgv(agent) } }),
    permissionMode: agent.permissionMode === 'full-trust' ? 'approve-all' : agent.permissionMode === 'deny-all' ? 'deny-all' : 'approve-reads',
    nonInteractivePermissions: 'fail',
    timeoutMs: Math.min(agent.timeout * 1000, ACP_MODEL_PROBE_TIMEOUT_MS)
  });
  try {
    return await probeModelsThroughAcpRuntime(runtime, {
      sessionKey: `agentdock-model-probe-${crypto.randomUUID()}`,
      agent: agent.id,
      mode: 'oneshot',
      cwd: agent.cwd ?? process.cwd(),
      sessionOptions: buildAcpxSessionOptions({ ...agent, model: targetModel })
    });
  } finally {
    await shutdownProbeRuntime(runtime);
    await rm(stateDir, { recursive: true, force: true });
  }
}

async function discoverThroughAcpWithFallback(
  probeFn: (agent: AgentConfig, model?: string) => Promise<AgentModelsResult | undefined>,
  agent: AgentConfig,
  model?: string
): Promise<AgentModelsResult | undefined> {
  const requested = model ?? agent.model;
  try {
    return await probeFn(agent, model);
  } catch (error) {
    if (!requested || error instanceof AgentModelProbeTimeoutError) throw error;
    const { fallbackModel, availableModels } = parseUnadvertisedModelFallback(error, requested);
    const shouldRetryWithoutStaleModel = availableModels.length > 0 || isModelUnavailableError(error);
    if (!shouldRetryWithoutStaleModel) throw error;
    const retryModel = fallbackModel && fallbackModel !== requested ? fallbackModel : undefined;
    try {
      return await probeFn({ ...agent, model: retryModel }, retryModel);
    } catch (retryError) {
      if (!retryModel || retryError instanceof AgentModelProbeTimeoutError || !isModelUnavailableError(retryError)) {
        throw retryError;
      }
      return await probeFn({ ...agent, model: undefined }, undefined);
    }
  }
}

function withLocalBinInPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
  if (platform === 'win32') return env;
  const resolvedHome = (env.HOME ?? homedir()).trim();
  if (!resolvedHome) return env;
  const localBin = join(resolvedHome, '.local', 'bin');
  const currentPath = env.PATH ?? '';
  const entries = currentPath.split(delimiter).filter(Boolean);
  if (entries.includes(localBin)) return env;
  return {
    ...env,
    PATH: entries.length > 0 ? `${currentPath}${delimiter}${localBin}` : localBin
  };
}

async function discoverThroughCli(
  agentId: string,
  agentEnv?: Record<string, string>,
  context?: { agent?: AgentConfig; model?: string }
): Promise<CliModelsDiscoveryResult> {
  const definition = resolveCliCommandDefinition(agentId, context?.agent);
  if (!definition) return { models: [] };
  const baseEnv = agentEnv && Object.keys(agentEnv).length ? { ...process.env, ...agentEnv } : { ...process.env };
  const resolvedBaseEnv = definition.command === 'agy' && !agentEnv?.HOME
    ? antigravitySpawnEnv(baseEnv)
    : baseEnv;
  const env = withLocalBinInPath(resolvedBaseEnv);
  const parseContext: CliCommandContext = { agent: context?.agent, model: context?.model, env };
  const argCandidates: ReadonlyArray<readonly string[]> = [definition.args, ...(definition.fallbackArgsList ?? [])];
  const invocations: CliInvocationCandidate[] = definition.resolveInvocations
    ? definition.resolveInvocations({ agent: context?.agent, argsCandidates: argCandidates })
    : (() => {
        const executable = resolveCliExecutable(definition, context?.agent);
        return argCandidates.map(args => ({ command: executable, args: [...args] }));
      })();
  let lastError: unknown;
  let lastResult: CliModelsDiscoveryResult = { models: [] };
  const missingCommands = new Set<string>();
  for (let i = 0; i < invocations.length; i += 1) {
    const { command, args } = invocations[i]!;
    if (missingCommands.has(command)) continue;
    try {
      const { stdout } = await run(command, args, {
        timeout: i === 0 ? 15_000 : 25_000,
        maxBuffer: 8 * 1024 * 1024,
        env
      });
      const parsed = await definition.parse(stdout, parseContext);
      lastResult = parsed;
      if (parsed.models.length > 0) return parsed;
    } catch (error) {
      lastError = error;
      if (error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'ENOENT') {
        missingCommands.add(command);
      }
    }
  }
  if (lastResult.models.length > 0) return lastResult;
  if (lastError) throw lastError;
  return lastResult;
}

export function agentRuntimeConfigCacheKey(agent: AgentConfig, engine: ExecutionEngineId = 'acpx'): string {
  return createHash('sha256').update(JSON.stringify({
    id: agent.id, engine, command: agent.command, args: agent.args, version: agent.version,
    cwd: agent.cwd ?? process.cwd(), env: Object.entries(agent.env).sort(([a], [b]) => a.localeCompare(b)),
    permissionMode: agent.permissionMode, timeout: agent.timeout
  })).digest('hex');
}

export function agentModelsCacheKey(agent: AgentConfig, model?: string, engine: ExecutionEngineId = 'acpx'): string {
  // Environment values may contain secrets; keep only their digest in cache keys.
  return createHash('sha256').update(JSON.stringify({
    id: agent.id, engine, command: agent.command, args: agent.args, version: agent.version,
    cwd: agent.cwd ?? process.cwd(), env: Object.entries(agent.env).sort(([a], [b]) => a.localeCompare(b)),
    configuredModel: agent.model, extraModels: agent.extraModels ?? [], model, permissionMode: agent.permissionMode, timeout: agent.timeout
  })).digest('hex');
}

export function modelsFromConfigOptions(configOptions: Array<Record<string, any>>, extraModels?: string[]): AgentModelsResult | undefined {
  const modelOption = configOptions.find(option => option.id === 'model' || option.category === 'model');
  const reasoningOption = configOptions.find(option => option.category === 'thought_level' || option.id === 'reasoning_effort' || option.id === 'effort');
  const names = collectOptionLabelMap(modelOption);
  const reasoningEfforts = (Array.isArray(reasoningOption?.options) ? reasoningOption.options : []).flatMap((option: any) => typeof option?.value === 'string' ? [{ id: option.value, name: typeof option.name === 'string' ? option.name : option.value }] : []);
  const currentModelId = typeof modelOption?.currentValue === 'string' ? modelOption.currentValue : undefined;
  const ids = [...names.keys()];
  if (!ids.length && !currentModelId && !reasoningEfforts.length) return undefined;
  const models = ids.map(id => buildAgentModel(id, names.get(id)));
  if (extraModels?.length) {
    const seen = new Set(models.map(item => item.id));
    for (const id of extraModels) {
      if (id && !seen.has(id)) {
        seen.add(id);
        models.push(buildAgentModel(id));
      }
    }
  }
  return {
    models,
    ...(currentModelId ? { defaultModel: currentModelId } : {}),
    reasoningEfforts,
    ...(typeof reasoningOption?.currentValue === 'string' ? { defaultReasoningEffort: reasoningOption.currentValue } : {}),
    source: 'acp'
  };
}

function sameModelIds(left: readonly AgentModel[], right: readonly AgentModel[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i]!.id !== right[i]!.id) return false;
  }
  return true;
}

function mergeBaseCatalogValue(existing: AgentModelsResult | undefined, fresh: AgentModelsResult): AgentModelsResult {
  if (!existing?.defaultModel) return fresh;
  if (fresh.models.some(item => item.id === existing.defaultModel)) {
    return { ...fresh, defaultModel: existing.defaultModel };
  }
  return fresh;
}

function syncBaseCatalogCache(
  agent: AgentConfig,
  engine: ExecutionEngineId,
  value: AgentModelsResult,
  expiresAt: number,
  externalFingerprint?: string,
  excludeKey?: string,
  discoveredModelIds?: string[]
): void {
  if (!value.models.length) return;
  const runtimeConfigKey = agentRuntimeConfigCacheKey(agent, engine);
  const baseKey = agentModelsCacheKey(agent, undefined, engine);
  if (baseKey !== excludeKey) {
    const existingBase = cache.get(baseKey);
    const fingerprintChanged = Boolean(externalFingerprint && existingBase?.externalFingerprint && existingBase.externalFingerprint !== externalFingerprint);
    if (!existingBase || fingerprintChanged || !sameModelIds(existingBase.value.models, value.models)) {
      const merged = mergeBaseCatalogValue(fingerprintChanged ? undefined : existingBase?.value, value);
      cache.set(baseKey, { agentId: agent.id, runtimeConfigKey, expiresAt, value: merged, externalFingerprint, discoveredModelIds });
    }
    const existingGood = lastGoodCache.get(baseKey);
    const goodFingerprintChanged = Boolean(externalFingerprint && existingGood?.externalFingerprint && existingGood.externalFingerprint !== externalFingerprint);
    if (!existingGood || goodFingerprintChanged || !sameModelIds(existingGood.value.models, value.models)) {
      const mergedGood = mergeBaseCatalogValue(goodFingerprintChanged ? undefined : existingGood?.value, value);
      lastGoodCache.set(baseKey, { agentId: agent.id, runtimeConfigKey, value: mergedGood, externalFingerprint, discoveredModelIds });
    }
  }
  // 同一 Agent 探测到模型目录变化（例如服务端新推送 gemini-helium）时，清理其余带旧模型列表的缓存键，
  // 防止切往新模型时命中旧列表。
  for (const [entryKey, entry] of cache.entries()) {
    if (entry.agentId !== agent.id || entryKey === excludeKey || entryKey === baseKey) continue;
    if (entry.value.models.length > 0 && !sameModelIds(entry.value.models, value.models)) {
      cache.delete(entryKey);
    }
  }
}

interface CachedAgentModelsEntry {
  agentId: string;
  runtimeConfigKey: string;
  expiresAt: number;
  value: AgentModelsResult;
  externalFingerprint?: string;
  /** 合并 extraModels 之前由 ACP / CLI 真实探测到的模型 ID 列表，供配置校验区分真实目录与用户自定义列表。 */
  discoveredModelIds?: string[];
}

interface LastGoodAgentModelsEntry {
  agentId: string;
  runtimeConfigKey: string;
  value: AgentModelsResult;
  externalFingerprint?: string;
  discoveredModelIds?: string[];
}

const cache = new Map<string, CachedAgentModelsEntry>();
/** 最近一次成功 ACP 探测结果的备份，熔断或短暂超时时优先返回可用模型目录。 */
const lastGoodCache = new Map<string, LastGoodAgentModelsEntry>();
/** 按 agent.id 记录连续超时次数与熔断截止时间戳。 */
const probeBreakers = new Map<string, { consecutiveTimeouts: number; openUntil: number }>();
// 同一个 (agent, model) 的并发探测合流（single-flight），避免连切模型或并发打开页面时
// 同时拉起多个重复的 oneshot CLI 子进程抢 CPU。
const inFlight = new Map<string, Promise<AgentModelsResult>>();

export function invalidateAgentModelsCache(agentId?: string): void {
  if (!agentId) {
    cache.clear();
    lastGoodCache.clear();
    probeBreakers.clear();
    return;
  }
  for (const [key, entry] of cache.entries()) {
    if (entry.agentId === agentId) cache.delete(key);
  }
  for (const [key, entry] of lastGoodCache.entries()) {
    if (entry.agentId === agentId) lastGoodCache.delete(key);
  }
  probeBreakers.delete(agentId);
}

export function seedAgentModelsCache(
  agent: AgentConfig,
  model: string | undefined,
  configOptions: Array<Record<string, any>> | undefined,
  nowMs = Date.now(),
  externalFingerprint?: string
): AgentModelsResult | undefined {
  if (!Array.isArray(configOptions) || !configOptions.length) return undefined;
  const rawParsed = modelsFromConfigOptions(configOptions);
  const parsed = modelsFromConfigOptions(configOptions, agent.extraModels);
  if (!parsed) return undefined;
  const discoveredModelIds = rawParsed?.models.map(item => item.id) ?? [];
  const runtimeConfigKey = agentRuntimeConfigCacheKey(agent, 'acpx');
  const expiresAt = nowMs + ACP_MODEL_POSITIVE_CACHE_TTL_MS;
  const key = agentModelsCacheKey(agent, model);
  cache.set(key, { agentId: agent.id, runtimeConfigKey, expiresAt, value: parsed, externalFingerprint, discoveredModelIds });
  lastGoodCache.set(key, { agentId: agent.id, runtimeConfigKey, value: parsed, externalFingerprint, discoveredModelIds });
  probeBreakers.delete(agent.id);
  if (model) {
    syncBaseCatalogCache(agent, 'acpx', parsed, expiresAt, externalFingerprint, key, discoveredModelIds);
  }
  return parsed;
}

/**
 * 同步读取与当前 Agent 运行时配置（command/args/cwd/env/engine）精确匹配的已验证可用模型 ID 列表。
 * 仅命中无 warning 的真实 ACP/CLI 探测结果，且返回不含 extraModels 混入的真实目录；
 * 若尚未探测或网关/环境变量刚变更，则返回 `undefined` 以免误伤合法配置。
 */
export function getVerifiedCachedAgentModelIds(
  agent: AgentConfig,
  engine: ExecutionEngineId = agent.engine ?? 'acpx',
  nowMs = Date.now()
): string[] | undefined {
  const runtimeConfigKey = agentRuntimeConfigCacheKey(agent, engine);
  for (const entry of cache.values()) {
    if (
      entry.agentId === agent.id
      && entry.runtimeConfigKey === runtimeConfigKey
      && entry.expiresAt > nowMs
      && !entry.value.warning
      && (entry.value.source === 'acp' || entry.value.source === 'cli')
      && entry.discoveredModelIds?.length
    ) {
      return [...entry.discoveredModelIds];
    }
  }
  for (const good of lastGoodCache.values()) {
    if (
      good.agentId === agent.id
      && good.runtimeConfigKey === runtimeConfigKey
      && !good.value.warning
      && (good.value.source === 'acp' || good.value.source === 'cli')
      && good.discoveredModelIds?.length
    ) {
      return [...good.discoveredModelIds];
    }
  }
  return undefined;
}

/**
 * 同步读取已缓存的模型探测结果，不触发任何冷启动子进程探测。
 * 供模型路由策略健康检查（GET /api/assistant/routing-policy）与派活期陈旧模型降级使用。
 */
export function getCachedAgentModels(
  agent: AgentConfig,
  model?: string,
  engine: ExecutionEngineId = agent.engine ?? 'acpx',
  nowMs = Date.now()
): AgentModelsResult | undefined {
  const keys = model
    ? [agentModelsCacheKey(agent, model, engine), agentModelsCacheKey(agent, undefined, engine)]
    : [agentModelsCacheKey(agent, undefined, engine)];
  for (const key of keys) {
    const entry = cache.get(key);
    if (entry && entry.expiresAt > nowMs && entry.value.models.length > 0) {
      return entry.value;
    }
  }
  for (const key of keys) {
    const good = lastGoodCache.get(key);
    if (good && good.value.models.length > 0) {
      return good.value;
    }
  }
  // 回退：同 agentId 下任意仍有效的缓存目录（例如仅按某具体模型探测过一次）。
  for (const entry of cache.values()) {
    if (entry.agentId === agent.id && entry.expiresAt > nowMs && entry.value.models.length > 0) {
      return entry.value;
    }
  }
  for (const good of lastGoodCache.values()) {
    if (good.agentId === agent.id && good.value.models.length > 0) {
      return good.value;
    }
  }
  return undefined;
}

export interface DiscoverAgentModelsOptions {
  /** 从活跃会话内存复用 configOptions，命中时跳过冷启动子进程探测（#26）。 */
  getActiveConfigOptions?: () => Promise<Array<Record<string, any>> | undefined> | Array<Record<string, any>> | undefined;
  /** 测试注入用：替换外部网关配置文件指纹，验证网关切换后自动失效缓存。 */
  externalConfigFingerprint?: string;
  /** 测试注入用：替换真实冷探测实现。 */
  probeAcp?: (agent: AgentConfig, model?: string) => Promise<AgentModelsResult | undefined>;
  /** 测试注入用：替换 CLI 兜底探测实现。 */
  probeCli?: (
    agentId: string,
    agentEnv?: Record<string, string>,
    context?: { agent?: AgentConfig; model?: string }
  ) => Promise<AgentModel[] | CliModelsDiscoveryResult>;
  /** 测试注入用：自定义时钟。 */
  now?: () => number;
  /** 测试注入用：自定义并发上限。 */
  maxConcurrency?: number;
}

export function resetAgentModelsProbeStateForTests(): void {
  cache.clear();
  lastGoodCache.clear();
  probeBreakers.clear();
  inFlight.clear();
  probeLimiter.resetForTests();
}

function mergeExtraModels(value: AgentModelsResult, extraModels?: string[]): AgentModelsResult {
  if (!extraModels?.length) return value;
  const seen = new Set(value.models.map(m => m.id));
  const extras = extraModels
    .filter(id => id && !seen.has(id))
    .map(id => buildAgentModel(id));
  return extras.length ? { ...value, models: [...value.models, ...extras] } : value;
}

export async function discoverAgentModels(
  agent: AgentConfig,
  model?: string,
  forceRefresh = false,
  engine: ExecutionEngineId = 'acpx',
  options: DiscoverAgentModelsOptions = {}
): Promise<AgentModelsResult> {
  const now = options.now ?? Date.now;
  const externalFingerprint = options.externalConfigFingerprint
    ?? await computeAgentExternalConfigFingerprint(agent).catch(() => undefined);
  const cacheKey = agentModelsCacheKey(agent, model, engine);
  const cached = cache.get(cacheKey);
  if (!forceRefresh && cached && cached.expiresAt > now()) {
    if (!cached.externalFingerprint && externalFingerprint) {
      cached.externalFingerprint = externalFingerprint;
    }
    if (!externalFingerprint || !cached.externalFingerprint || cached.externalFingerprint === externalFingerprint) {
      return cached.value;
    }
    // 外部网关/配置文件发生变化（如 Magpie 切网关或更新插件目录）：立即失效陈旧缓存与熔断器。
    cache.delete(cacheKey);
    probeBreakers.delete(agent.id);
  }

  // 若已有活跃会话内存缓存了该 Agent 的 configOptions，非强制刷新时直接复用，免去冷启动子进程（#26）。
  // 但若本次显式请求了某个 model（如服务端刚上线的新模型 gemini-helium），且该活跃会话的旧目录里并不包含它，
  // 绝不能拿陈旧活跃会话目录短路返回，必须走实时 ACP 探测获取最新列表。
  if (!forceRefresh && engine !== 'herder' && options.getActiveConfigOptions) {
    const liveOptions = await Promise.resolve(options.getActiveConfigOptions()).catch(() => undefined);
    const parsedLive = Array.isArray(liveOptions) && liveOptions.length
      ? modelsFromConfigOptions(liveOptions, agent.extraModels)
      : undefined;
    const liveIds = parsedLive?.models.map(item => item.id) ?? [];
    const matchesRequestedModel = !model
      || liveIds.length === 0
      || parsedLive?.defaultModel === model
      || Boolean(resolveModelAgainstAvailable(model, liveIds));
    if (parsedLive && matchesRequestedModel) {
      const seeded = seedAgentModelsCache(agent, model, liveOptions, now(), externalFingerprint);
      if (seeded) return seeded;
    }
  }

  const flightKey = forceRefresh ? `${cacheKey}:refresh` : `${cacheKey}:${externalFingerprint ?? ''}`;
  const existing = inFlight.get(flightKey);
  if (existing) return existing;

  const rawProbeAcp = options.probeAcp ?? probeAcpOnce;
  const probeCli = options.probeCli ?? discoverThroughCli;
  const runtimeConfigKey = agentRuntimeConfigCacheKey(agent, engine);

  const pending = (async (): Promise<AgentModelsResult> => {
    let value: AgentModelsResult | undefined;
    let warning: string | undefined;
    let acpProbeFailed = false;
    let acpProbeRejectedModel = false;
    const goodEntry = lastGoodCache.get(cacheKey);
    const usableGood = goodEntry && (!externalFingerprint || !goodEntry.externalFingerprint || goodEntry.externalFingerprint === externalFingerprint)
      ? goodEntry.value
      : undefined;
    // Herdr 引擎直驱原生 CLI，跳过 ACP 探测：直接走 CLI 探测 + extraModels + 允许自由输入模型 ID。
    if (engine !== 'herder') {
      const breaker = probeBreakers.get(agent.id);
      if (!forceRefresh && breaker && breaker.openUntil > now()) {
        acpProbeFailed = true;
        warning = 'Agent 配置探测连续超时，已暂缓自动探测并优先使用缓存/备用信息，稍后可手动重新读取。';
        if (usableGood) value = { ...usableGood };
      } else {
        try {
          value = await probeLimiter.run(
            () => discoverThroughAcpWithFallback(rawProbeAcp, agent, model),
            options.maxConcurrency
          );
          if (value?.models.length || value?.reasoningEfforts.length || value?.defaultModel) {
            probeBreakers.delete(agent.id);
          }
        } catch (error) {
          acpProbeFailed = true;
          acpProbeRejectedModel = isModelUnavailableError(error);
          warning = agentModelProbeWarning(error);
          if (error instanceof AgentModelProbeTimeoutError) {
            const prev = probeBreakers.get(agent.id);
            const consecutiveTimeouts = (prev?.consecutiveTimeouts ?? 0) + 1;
            const openUntil = consecutiveTimeouts >= ACP_MODEL_BREAKER_THRESHOLD
              ? now() + ACP_MODEL_BREAKER_COOLDOWN_MS
              : 0;
            probeBreakers.set(agent.id, { consecutiveTimeouts, openUntil });
          }
          if (usableGood) value = { ...usableGood };
        }
      }
    }
    if (!value?.models.length) {
      try {
        const rawCli = await probeCli(agent.id, agent.env, { agent, model });
        const cli: CliModelsDiscoveryResult = Array.isArray(rawCli) ? { models: rawCli } : rawCli;
        if (cli.models.length) {
          const cliIds = cli.models.map(item => item.id);
          const configuredMatchesCli = Boolean(
            agent.model
            && !acpProbeRejectedModel
            && (cliIds.includes(agent.model) || Boolean(resolveModelAgainstAvailable(agent.model, cliIds)) || Boolean(agent.extraModels?.includes(agent.model)))
          );
          const defaultModel = configuredMatchesCli
            ? agent.model
            : (cli.defaultModel || (!acpProbeRejectedModel ? agent.model : undefined));
          const reasoningEfforts = cli.reasoningEfforts?.length ? cli.reasoningEfforts : (value?.reasoningEfforts ?? []);
          const defaultReasoningEffort = cli.defaultReasoningEffort ?? value?.defaultReasoningEffort;
          value = {
            models: cli.models,
            ...(defaultModel ? { defaultModel } : {}),
            reasoningEfforts,
            ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
            source: 'cli'
          };
        }
      } catch { /* Fall through to the Agent's configured default. */ }
    }
    if (!value) {
      // 当探测失败/出错或未探测到任何可用模型时，严禁把未经证实或已失败的 agent.model 回落填为 defaultModel，
      // 避免刷新循环与新建会话持续撞击同一失效模型（Issue #150）；仅在 Herdr 跳过 ACP 且无报错，
      // 或 agent.model 明确登记在 extraModels 且无探测报错时保留。
      const allowConfiguredDefault = !acpProbeFailed && !warning && Boolean(
        agent.model && (engine === 'herder' || agent.extraModels?.includes(agent.model))
      );
      value = {
        models: [],
        ...(allowConfiguredDefault && agent.model ? { defaultModel: agent.model } : {}),
        reasoningEfforts: [],
        source: 'agent'
      };
    }
    const discoveredModelIds = (value.source === 'acp' || value.source === 'cli') && value.models.length > 0
      ? value.models.map(item => item.id)
      : undefined;
    // Merge user-supplied extra models (e.g. reverse-proxied models not advertised
    // by the provider's /models endpoint). Existing IDs take precedence to keep
    // their display names; extra models fall back to using the ID as the name.
    value = mergeExtraModels(value, agent.extraModels);
    const isPositiveResult = !warning && (value.source === 'acp' || (value.source === 'cli' && value.models.length > 0));
    const ttlMs = isPositiveResult ? ACP_MODEL_POSITIVE_CACHE_TTL_MS : ACP_MODEL_NEGATIVE_CACHE_TTL_MS;
    const expiresAt = now() + ttlMs;
    if (isPositiveResult) {
      lastGoodCache.set(cacheKey, { agentId: agent.id, runtimeConfigKey, value, externalFingerprint, discoveredModelIds });
      syncBaseCatalogCache(agent, engine, value, expiresAt, externalFingerprint, cacheKey, discoveredModelIds);
    }
    if (warning) value = { ...value, warning };
    cache.set(cacheKey, { agentId: agent.id, runtimeConfigKey, expiresAt, value, externalFingerprint, discoveredModelIds });
    return value;
  })();
  inFlight.set(flightKey, pending);
  try { return await pending; }
  finally { if (inFlight.get(flightKey) === pending) inFlight.delete(flightKey); }
}
