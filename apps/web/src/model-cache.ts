import { api, type AgentModel, type AgentModelsResult, type ExecutionEngineId } from './api';
import { bi } from './i18n';
import { isRemoteNodeId } from './nodes/node-routing';

type ModelCacheStorage = Pick<Storage, 'getItem' | 'setItem'> & Partial<Pick<Storage, 'removeItem' | 'key' | 'length'>>;
type CachedAgentModels = { savedAt: number; value: AgentModelsResult };

const CACHE_PREFIX = 'agentdock.agent_models.v1';
const CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

const browserStorage = (): ModelCacheStorage | undefined => {
  try { return typeof window === 'undefined' ? undefined : window.localStorage; }
  catch { return undefined; }
};

const cacheKey = (agentId: string, model?: string, engine?: ExecutionEngineId) =>
  `${CACHE_PREFIX}:${encodeURIComponent(agentId)}:${encodeURIComponent(model ?? '')}${engine && engine !== 'acpx' ? `:${engine}` : ''}`;

const validOptions = (value: unknown): value is AgentModel[] => Array.isArray(value) && value.every(option => option && typeof option === 'object' && typeof (option as AgentModel).id === 'string' && typeof (option as AgentModel).name === 'string');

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

function readCachedEntry(agentId: string, model: string | undefined, storage: ModelCacheStorage, now: number, engine?: ExecutionEngineId): AgentModelsResult | undefined {
  try {
    const raw = storage.getItem(cacheKey(agentId, model, engine));
    if (!raw) return undefined;
    const cached = JSON.parse(raw) as Partial<CachedAgentModels>;
    if (typeof cached.savedAt !== 'number' || now - cached.savedAt > CACHE_MAX_AGE_MS || !validResult(cached.value)) return undefined;
    return cached.value;
  } catch { return undefined; }
}

export function readCachedAgentModels(agentId: string, model?: string, storage: ModelCacheStorage | undefined = browserStorage(), now = Date.now(), engine?: ExecutionEngineId): AgentModelsResult | undefined {
  if (!agentId || !storage) return undefined;
  return readCachedEntry(agentId, model, storage, now, engine);
}

/**
 * 供 React Query `initialData`（SWR 初始占位）读取：精确命中优先，未命中时回落到同 Agent 的基础目录缓存，
 * 让用户在切换新模型或打开草稿时立即展开下拉列表，同时由后台 SWR 静默补刷该模型对应的思考深度。
 */
export function readInitialAgentModels(agentId: string, model?: string, storage: ModelCacheStorage | undefined = browserStorage(), now = Date.now(), engine?: ExecutionEngineId): AgentModelsResult | undefined {
  if (!agentId || !storage) return undefined;
  const exact = readCachedEntry(agentId, model, storage, now, engine);
  if (exact) return exact;
  if (model) return readCachedEntry(agentId, undefined, storage, now, engine);
  return undefined;
}

export function writeCachedAgentModels(agentId: string, model: string | undefined, value: AgentModelsResult, storage: ModelCacheStorage | undefined = browserStorage(), now = Date.now(), engine?: ExecutionEngineId): void {
  if (!agentId || !storage || !validResult(value)) return;
  try {
    const payload = JSON.stringify({ savedAt: now, value } satisfies CachedAgentModels);
    storage.setItem(cacheKey(agentId, model, engine), payload);
    // 同步刷新同 Agent 基础目录缓存：只要拿到非空模型列表就保持基础缓存最新，
    // 避免 7 天 TTL 内的陈旧基础缓存缺少刚上线的新模型（如 gemini-helium）导致切换瞬间回弹。
    if (model && value.models.length > 0) {
      const existingBase = readCachedEntry(agentId, undefined, storage, now, engine);
      const mergedBase: AgentModelsResult = existingBase?.defaultModel
        && value.models.some(item => item.id === existingBase.defaultModel)
        ? { ...value, defaultModel: existingBase.defaultModel }
        : value;
      storage.setItem(cacheKey(agentId, undefined, engine), JSON.stringify({ savedAt: now, value: mergedBase } satisfies CachedAgentModels));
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
  const cached = isRemoteTarget ? undefined : readCachedAgentModels(agentId, model, undefined, Date.now(), engine);
  let result: AgentModelsResult;
  try { result = await api.agentModels(agentId, model, refresh, sshHost, engine, nodeId); }
  catch (error) {
    if (cached?.source !== 'acp') throw error;
    return { ...cached, warning: bi("Agent 配置请求失败，正在显示上次成功读取的选项，可重新读取。", "Failed to fetch Agent options; showing last cached options. You can refresh to retry.") };
  }
  const reconciled = engine === 'herder' ? result : reconcileAgentModels(result, cached);
  if (!isRemoteTarget && !reconciled.warning) {
    if (refresh && reconciled.models.length > 0) {
      clearCachedAgentModels(agentId);
    }
    writeCachedAgentModels(agentId, model, reconciled, undefined, Date.now(), engine);
  }
  return reconciled;
}
