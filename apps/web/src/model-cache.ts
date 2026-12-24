import { api, type AgentModel, type AgentModelsResult, type ExecutionEngineId } from './api';
import { bi } from './i18n';
import { isRemoteNodeId } from './nodes/node-routing';

type ModelCacheStorage = Pick<Storage, 'getItem' | 'setItem'> & Partial<Pick<Storage, 'removeItem' | 'key' | 'length'>>;
type CachedAgentModels = { savedAt: number; value: AgentModelsResult };

const CACHE_PREFIX = 'agentdock.agent_models.v1';
const CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
/** 前端模型目录 SWR 新鲜度窗口：与服务端 5 分钟正缓存 TTL 对齐，避免进页/切会话反复重复探测。 */
export const AGENT_MODELS_STALE_TIME_MS = 5 * 60_000;

export interface CachedAgentModelsSnapshot {
  value: AgentModelsResult;
  savedAt: number;
  exact: boolean;
}

type AgentModelsQueryCacheReader = {
  getQueryState<TData = unknown>(queryKey: readonly unknown[]): { data?: TData; dataUpdatedAt?: number } | undefined;
  getQueriesData<TData = unknown>(filters: { queryKey: readonly unknown[] }): Array<[readonly unknown[], TData | undefined]>;
};

const browserStorage = (): ModelCacheStorage | undefined => {
  try { return typeof window === 'undefined' ? undefined : window.localStorage; }
  catch { return undefined; }
};

const cacheKey = (agentId: string, model?: string, engine?: ExecutionEngineId) =>
  `${CACHE_PREFIX}:${encodeURIComponent(agentId)}:${encodeURIComponent(model ?? '')}${engine && engine !== 'acpx' ? `:${engine}` : ''}`;

const validOptions = (value: unknown): value is AgentModel[] => Array.isArray(value) && value.every(option => option && typeof option === 'object' && typeof (option as AgentModel).id === 'string' && typeof (option as AgentModel).name === 'string' && ((option as AgentModel).displayId === undefined || typeof (option as AgentModel).displayId === 'string'));

const validResult = (value: unknown): value is AgentModelsResult => {
  if (!value || typeof value !== 'object') return false;
  const result = value as Partial<AgentModelsResult>;
  return validOptions(result.models) && validOptions(result.reasoningEfforts)
    && (result.defaultModel === undefined || typeof result.defaultModel === 'string')
    && (result.defaultReasoningEffort === undefined || typeof result.defaultReasoningEffort === 'string')
    && (result.warning === undefined || typeof result.warning === 'string')
    && (result.source === undefined || result.source === 'acp' || result.source === 'cli' || result.source === 'agent');
};

export const agentModelsQueryKey = (agentId?: string, model?: string, sshHost?: string, engine?: ExecutionEngineId, nodeId?: string) => {
  const hostScope = isRemoteNodeId(nodeId) ? `node:${nodeId}` : (sshHost ?? 'local');
  return engine && engine !== 'acpx'
    ? (['agent-models', agentId ?? '', model ?? '', hostScope, engine] as const)
    : (['agent-models', agentId ?? '', model ?? '', hostScope] as const);
};

function readCachedRecord(agentId: string, model: string | undefined, storage: ModelCacheStorage, now: number, engine?: ExecutionEngineId): CachedAgentModels | undefined {
  try {
    const raw = storage.getItem(cacheKey(agentId, model, engine));
    if (!raw) return undefined;
    const cached = JSON.parse(raw) as Partial<CachedAgentModels>;
    if (typeof cached.savedAt !== 'number' || now - cached.savedAt > CACHE_MAX_AGE_MS || !validResult(cached.value)) return undefined;
    return { savedAt: cached.savedAt, value: cached.value };
  } catch { return undefined; }
}

function readCachedEntry(agentId: string, model: string | undefined, storage: ModelCacheStorage, now: number, engine?: ExecutionEngineId): AgentModelsResult | undefined {
  return readCachedRecord(agentId, model, storage, now, engine)?.value;
}

function readAnyCachedAgentRecord(agentId: string, storage: ModelCacheStorage, now: number, engine?: ExecutionEngineId): CachedAgentModels | undefined {
  if (typeof storage.length !== 'number' || typeof storage.key !== 'function') return undefined;
  const prefix = `${CACHE_PREFIX}:${encodeURIComponent(agentId)}:`;
  const targetEngine = engine && engine !== 'acpx' ? engine : undefined;
  let best: CachedAgentModels | undefined;
  try {
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (!key || !key.startsWith(prefix)) continue;
      const tail = key.slice(prefix.length);
      const colonIdx = tail.indexOf(':');
      const keyEngine = colonIdx >= 0 ? tail.slice(colonIdx + 1) : undefined;
      if (keyEngine !== targetEngine) continue;
      const raw = storage.getItem(key);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as Partial<CachedAgentModels>;
      if (typeof parsed.savedAt !== 'number' || now - parsed.savedAt > CACHE_MAX_AGE_MS || !validResult(parsed.value)) continue;
      if (!parsed.value.models.length) continue;
      if (!best || parsed.savedAt > best.savedAt) {
        best = { savedAt: parsed.savedAt, value: parsed.value };
      }
    }
  } catch { /* ignore storage scan errors */ }
  return best;
}

export function readCachedAgentModels(agentId: string, model?: string, storage: ModelCacheStorage | undefined = browserStorage(), now = Date.now(), engine?: ExecutionEngineId): AgentModelsResult | undefined {
  if (!agentId || !storage) return undefined;
  return readCachedEntry(agentId, model, storage, now, engine);
}

/**
 * 供 React Query `initialData` + `initialDataUpdatedAt` 读取（保留缓存写入时间戳与是否精确命中）：
 * - 精确命中且具备有效模型目录时返回 `exact: true` 与真实 `savedAt`，在 staleTime 内免发重复请求；
 * - 未精确命中时依次回落到同 Agent 基础目录或任意最新同引擎缓存（`exact: false`），立即渲染下拉并在后台静默 SWR 补刷。
 */
export function readInitialAgentModelsEntry(agentId: string, model?: string, storage: ModelCacheStorage | undefined = browserStorage(), now = Date.now(), engine?: ExecutionEngineId): CachedAgentModelsSnapshot | undefined {
  if (!agentId || !storage) return undefined;
  const exact = readCachedRecord(agentId, model, storage, now, engine);
  if (exact) {
    const usableExact = !exact.value.warning && (exact.value.models.length > 0 || exact.value.source === 'acp' || exact.value.source === 'cli');
    return { value: exact.value, savedAt: usableExact ? exact.savedAt : 0, exact: usableExact };
  }
  if (model) {
    const base = readCachedRecord(agentId, undefined, storage, now, engine);
    if (base) return { value: base.value, savedAt: 0, exact: false };
  }
  const sibling = readAnyCachedAgentRecord(agentId, storage, now, engine);
  if (sibling) return { value: sibling.value, savedAt: 0, exact: false };
  return undefined;
}

/**
 * 供 React Query `initialData`（SWR 初始占位）读取：精确命中优先，未命中时回落到同 Agent 的基础目录缓存，
 * 让用户在切换新模型或打开草稿时立即展开下拉列表，同时由后台 SWR 静默补刷该模型对应的思考深度。
 */
export function readInitialAgentModels(agentId: string, model?: string, storage: ModelCacheStorage | undefined = browserStorage(), now = Date.now(), engine?: ExecutionEngineId): AgentModelsResult | undefined {
  return readInitialAgentModelsEntry(agentId, model, storage, now, engine)?.value;
}

/**
 * 从 React Query 内存缓存读取同 Agent 的模型目录（跨会话切换组件重挂载时仍可秒级复用，含 SSH / 远端节点）：
 * - 精确命中当前 `(agentId, model, hostScope, engine)` 时返回 `exact: true` 及真实 `dataUpdatedAt`；
 * - 否则回落到同 Agent + 同 hostScope + 同 engine 下已有非空目录的兄弟缓存，立即展示不闪 loading。
 */
export function readMemoryAgentModels(
  qc: AgentModelsQueryCacheReader,
  agentId?: string,
  model?: string,
  sshHost?: string,
  engine?: ExecutionEngineId,
  nodeId?: string
): CachedAgentModelsSnapshot | undefined {
  if (!agentId) return undefined;
  const exactKey = agentModelsQueryKey(agentId, model, sshHost, engine, nodeId);
  const exactState = qc.getQueryState<AgentModelsResult>(exactKey);
  if (exactState?.data && validResult(exactState.data)) {
    const usableExact = !exactState.data.warning && (exactState.data.models.length > 0 || exactState.data.source === 'acp' || exactState.data.source === 'cli');
    return {
      value: exactState.data,
      savedAt: usableExact ? (exactState.dataUpdatedAt ?? 0) : 0,
      exact: usableExact && Boolean(exactState.dataUpdatedAt)
    };
  }
  const targetHostScope = isRemoteNodeId(nodeId) ? `node:${nodeId}` : (sshHost ?? 'local');
  const targetEngine = engine && engine !== 'acpx' ? engine : undefined;
  let best: { value: AgentModelsResult; updatedAt: number } | undefined;
  for (const [key, data] of qc.getQueriesData<AgentModelsResult>({ queryKey: ['agent-models', agentId] })) {
    if (!data || !validResult(data) || !data.models.length) continue;
    if (key[3] !== targetHostScope || key[4] !== targetEngine) continue;
    const updatedAt = qc.getQueryState<AgentModelsResult>(key)?.dataUpdatedAt ?? 0;
    if (!best || updatedAt > best.updatedAt) {
      best = { value: data, updatedAt };
    }
  }
  return best ? { value: best.value, savedAt: 0, exact: false } : undefined;
}

/**
 * 按指定 model 探测模型专属思考深度时，ACP 会把本次探测的 model 回显为 currentModelId/defaultModel；
 * 保留同 Agent 基础目录中的真实 defaultModel（或去掉与探测参数同值的回显），
 * 避免「默认」角标跟着用户当前选中的非默认模型跑偏。
 */
export function normalizeProbedAgentModelsDefault(
  result: AgentModelsResult,
  probedModel: string | undefined,
  baseCached?: AgentModelsResult
): AgentModelsResult {
  const trimmedProbed = probedModel?.trim();
  if (!trimmedProbed || result.models.length === 0) return result;
  if (baseCached?.defaultModel && result.models.some(item => item.id === baseCached.defaultModel)) {
    return result.defaultModel === baseCached.defaultModel
      ? result
      : { ...result, defaultModel: baseCached.defaultModel };
  }
  if (result.defaultModel === trimmedProbed) {
    const { defaultModel: _echoed, ...rest } = result;
    return rest;
  }
  return result;
}

export function writeCachedAgentModels(agentId: string, model: string | undefined, value: AgentModelsResult, storage: ModelCacheStorage | undefined = browserStorage(), now = Date.now(), engine?: ExecutionEngineId): void {
  if (!agentId || !storage || !validResult(value)) return;
  try {
    const existingBase = model ? readCachedEntry(agentId, undefined, storage, now, engine) : undefined;
    const normalizedValue: AgentModelsResult = model
      && existingBase?.defaultModel
      && value.models.some(item => item.id === existingBase.defaultModel)
      ? { ...value, defaultModel: existingBase.defaultModel }
      : value;
    const payload = JSON.stringify({ savedAt: now, value: normalizedValue } satisfies CachedAgentModels);
    storage.setItem(cacheKey(agentId, model, engine), payload);
    // 同步刷新同 Agent 基础目录缓存：只要拿到非空模型列表就保持基础缓存最新，
    // 避免 7 天 TTL 内的陈旧基础缓存缺少刚上线的新模型（如 gemini-helium）导致切换瞬间回弹。
    if (model && normalizedValue.models.length > 0) {
      storage.setItem(cacheKey(agentId, undefined, engine), JSON.stringify({ savedAt: now, value: normalizedValue } satisfies CachedAgentModels));
    }
  } catch { /* localStorage may be unavailable or full; the network result remains usable. */ }
}

/** 清理指定 Agent 在浏览器本地缓存的所有模型目录（用于修改网关配置或探测到目录已变更后）。 */
export function clearCachedAgentModels(agentId: string, storage: ModelCacheStorage | undefined = browserStorage()): void {
  if (!agentId || !storage || typeof storage.removeItem !== 'function') return;
  const prefix = `${CACHE_PREFIX}:${encodeURIComponent(agentId)}:`;
  try {
    if (typeof storage.length === 'number' && typeof storage.key === 'function') {
      const toRemove: string[] = [];
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (key && key.startsWith(prefix)) toRemove.push(key);
      }
      for (const key of toRemove) storage.removeItem(key);
    } else {
      storage.removeItem(cacheKey(agentId, undefined));
    }
  } catch { /* ignore storage cleanup errors */ }
}

/** 降级信息不能覆盖上次成功的 ACP 能力；缓存内容也必须明确标记。 */
export function reconcileAgentModels(result: AgentModelsResult, cached?: AgentModelsResult): AgentModelsResult {
  if (cached?.source === 'acp' && !cached.warning && (result.source !== 'acp' || result.warning)) {
    return { ...cached, warning: bi(`${result.warning ?? '本次未能读取完整 Agent 配置。'} 正在显示上次成功读取的选项。`, `${result.warning ?? 'Could not load full Agent configuration.'} Showing last cached options.`) };
  }
  return result;
}

export async function loadAgentModels(agentId: string, model?: string, refresh = false, sshHost?: string, engine?: ExecutionEngineId, nodeId?: string): Promise<AgentModelsResult> {
  // 远端模型目录（SSH 或联邦远端节点）取决于目标机器上的 Agent 配置，不能和本机共用 localStorage 缓存。
  const isRemoteTarget = Boolean(sshHost) || isRemoteNodeId(nodeId);
  const now = Date.now();
  const cached = isRemoteTarget ? undefined : readCachedAgentModels(agentId, model, undefined, now, engine);
  const baseCached = (!isRemoteTarget && model)
    ? readCachedAgentModels(agentId, undefined, undefined, now, engine)
    : undefined;
  let result: AgentModelsResult;
  try { result = await api.agentModels(agentId, model, refresh, sshHost, engine, nodeId); }
  catch (error) {
    if (cached?.source !== 'acp') throw error;
    return { ...cached, warning: bi("Agent 配置请求失败，正在显示上次成功读取的选项，可重新读取。", "Failed to fetch Agent options; showing last cached options. You can refresh to retry.") };
  }
  const rawReconciled = engine === 'herder' ? result : reconcileAgentModels(result, cached);
  const reconciled = normalizeProbedAgentModelsDefault(rawReconciled, model, refresh ? undefined : baseCached);
  if (!isRemoteTarget && !reconciled.warning) {
    if (refresh && reconciled.models.length > 0) {
      clearCachedAgentModels(agentId);
    }
    writeCachedAgentModels(agentId, model, reconciled, undefined, Date.now(), engine);
  }
  return reconciled;
}
