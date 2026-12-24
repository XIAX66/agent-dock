import { describe, expect, it, vi } from 'vitest';
import { agentModelsQueryKey, clearCachedAgentModels, normalizeProbedAgentModelsDefault, readCachedAgentModels, readInitialAgentModels, readInitialAgentModelsEntry, readMemoryAgentModels, writeCachedAgentModels, reconcileAgentModels } from './model-cache';

const memoryStorage = () => {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    key: vi.fn((index: number) => [...values.keys()][index] ?? null),
    getItem: vi.fn((key: string) => values.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => { values.set(key, value); }),
    removeItem: vi.fn((key: string) => { values.delete(key); })
  };
};

const result = {
  models: [{ id: 'opus', name: 'Opus' }],
  defaultModel: 'opus',
  reasoningEfforts: [{ id: 'max', name: 'Max' }],
  defaultReasoningEffort: 'max',
  source: 'acp' as const
};

describe('agent model cache', () => {
  it('reuses the last successful model result for the same agent and model', () => {
    const storage = memoryStorage();
    writeCachedAgentModels('claude', 'opus', result, storage, 1_000);
    expect(readCachedAgentModels('claude', 'opus', storage, 2_000)).toEqual(result);
    expect(readCachedAgentModels('claude', 'sonnet', storage, 2_000)).toBeUndefined();
    // 切换未探测过的新模型时，SWR 初始占位回落到同 Agent 基础目录缓存，下拉立即可用不闪空。
    expect(readInitialAgentModels('claude', 'sonnet', storage, 2_000)).toEqual(result);
    expect(readCachedAgentModels('claude', undefined, storage, 2_000)).toEqual(result);
  });

  it('ignores expired and malformed cache entries', () => {
    const storage = memoryStorage();
    writeCachedAgentModels('claude', 'opus', result, storage, 1_000);
    expect(readCachedAgentModels('claude', 'opus', storage, 8 * 24 * 60 * 60_000)).toBeUndefined();
    storage.setItem('agentdock.agent_models.v1:claude:opus', '{bad json');
    expect(readCachedAgentModels('claude', 'opus', storage, 2_000)).toBeUndefined();
  });

  it('does not fail when browser storage rejects writes', () => {
    const storage = { getItem: () => null, setItem: () => { throw new Error('quota'); } };
    expect(() => writeCachedAgentModels('claude', 'opus', result, storage)).not.toThrow();
  });

  it('clears only the targeted agent entries via clearCachedAgentModels', () => {
    const storage = memoryStorage();
    writeCachedAgentModels('codex', 'llmbox/gpt-6.1-sol', result, storage, 1_000);
    writeCachedAgentModels('claude', 'opus', result, storage, 1_000);
    clearCachedAgentModels('codex', storage);
    expect(readCachedAgentModels('codex', 'llmbox/gpt-6.1-sol', storage, 2_000)).toBeUndefined();
    expect(readCachedAgentModels('codex', undefined, storage, 2_000)).toBeUndefined();
    expect(readCachedAgentModels('claude', 'opus', storage, 2_000)).toEqual(result);
  });

  it('refreshes an existing base catalog cache when a per-model fetch discovers newly rolled-out models (e.g. gemini-helium)', () => {
    const storage = memoryStorage();
    const preHelium = {
      models: [
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }
      ],
      defaultModel: 'gemini-4-neon',
      reasoningEfforts: [{ id: 'high', name: 'High' }],
      defaultReasoningEffort: 'high',
      source: 'acp' as const
    };
    const postHelium = {
      models: [
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
        { id: 'gemini-helium', name: 'Gemini Helium' }
      ],
      defaultModel: 'gemini-4-neon',
      reasoningEfforts: [{ id: 'high', name: 'High' }, { id: 'xhigh', name: 'Extra' }],
      defaultReasoningEffort: 'high',
      source: 'acp' as const
    };

    // 旧基础缓存已存在（7 天未过期）
    writeCachedAgentModels('antigravity', undefined, preHelium, storage, 1_000);
    // 随后按当前模型刷新到带 gemini-helium 的新目录 -> 基础缓存必须同步更新！
    writeCachedAgentModels('antigravity', 'gemini-4-neon', postHelium, storage, 2_000);

    const initialForHelium = readInitialAgentModels('antigravity', 'gemini-helium', storage, 3_000);
    expect(initialForHelium?.models.map(m => m.id)).toContain('gemini-helium');
    expect(initialForHelium?.defaultModel).toBe('gemini-4-neon');
  });

  it('preserves exact savedAt for fresh SWR hits and falls back cleanly to sibling entries', () => {
    const storage = memoryStorage();
    writeCachedAgentModels('antigravity', 'gemini-4-neon', result, storage, 5_000);

    const exact = readInitialAgentModelsEntry('antigravity', 'gemini-4-neon', storage, 6_000);
    expect(exact).toEqual({ value: result, savedAt: 5_000, exact: true });

    const fallback = readInitialAgentModelsEntry('antigravity', 'gemini-helium', storage, 6_000);
    expect(fallback).toEqual({ value: result, savedAt: 0, exact: false });

    // 即使基础键缺失，仍可扫描同 Agent 同引擎的最新非空缓存作为初始占位。
    storage.removeItem('agentdock.agent_models.v1:antigravity:');
    const sibling = readInitialAgentModelsEntry('antigravity', 'gemini-helium', storage, 6_000);
    expect(sibling).toEqual({ value: result, savedAt: 0, exact: false });

    // 不跨执行引擎泄漏（herder 不会误读 acpx 缓存）。
    expect(readInitialAgentModelsEntry('antigravity', 'gemini-helium', storage, 6_000, 'herder')).toBeUndefined();
  });

  it('reuses in-memory React Query entries across session switches including SSH and remote nodes', () => {
    const exactKey = agentModelsQueryKey('antigravity', 'gemini-4-neon', undefined, 'acpx', 'node_sg');
    const otherModelKey = agentModelsQueryKey('antigravity', 'gemini-4-carbon', undefined, 'acpx', 'node_sg');
    const localKey = agentModelsQueryKey('antigravity', 'gemini-4-neon');
    const store = new Map<string, { key: readonly unknown[]; data: typeof result; dataUpdatedAt: number }>([
      [JSON.stringify(exactKey), { key: exactKey, data: result, dataUpdatedAt: 12_345 }],
      [JSON.stringify(localKey), { key: localKey, data: { ...result, defaultModel: 'local-only' }, dataUpdatedAt: 99_999 }]
    ]);
    const mockQc = {
      getQueryState: <T,>(key: readonly unknown[]) => {
        const hit = store.get(JSON.stringify(key));
        return hit ? { data: hit.data as unknown as T, dataUpdatedAt: hit.dataUpdatedAt } : undefined;
      },
      getQueriesData: <T,>({ queryKey }: { queryKey: readonly unknown[] }) => (
        [...store.values()]
          .filter(entry => queryKey.every((part, idx) => entry.key[idx] === part))
          .map(entry => [entry.key, entry.data as unknown as T] as [readonly unknown[], T | undefined])
      )
    };

    expect(readMemoryAgentModels(mockQc, 'antigravity', 'gemini-4-neon', undefined, 'acpx', 'node_sg')).toEqual({
      value: result,
      savedAt: 12_345,
      exact: true
    });
    // 同远端节点切换模型时复用同节点内存目录，不跨节点错用本地目录。
    expect(readMemoryAgentModels(mockQc, 'antigravity', 'gemini-4-carbon', undefined, 'acpx', 'node_sg')).toEqual({
      value: result,
      savedAt: 0,
      exact: false
    });
    expect(readMemoryAgentModels(mockQc, 'antigravity', 'gemini-4-carbon', 'prod-ssh', 'acpx')).toBeUndefined();
    expect(otherModelKey[3]).toBe('node:node_sg');
  });
  it('preserves base defaultModel instead of letting a probed non-default model hijack the default badge', () => {
    const storage = memoryStorage();
    const baseCatalog = {
      models: [
        { id: 'default', name: 'Default (recommended)' },
        { id: 'sonnet', name: 'Sonnet 5.5' },
        { id: 'opus', name: 'Opus 5.5' }
      ],
      defaultModel: 'default',
      reasoningEfforts: [{ id: 'high', name: 'High' }],
      defaultReasoningEffort: 'high',
      source: 'acp' as const
    };
    const probedSonnet = {
      ...baseCatalog,
      defaultModel: 'sonnet'
    };

    writeCachedAgentModels('claude', undefined, baseCatalog, storage, 1_000);
    writeCachedAgentModels('claude', 'sonnet', probedSonnet, storage, 2_000);

    expect(readCachedAgentModels('claude', 'sonnet', storage, 3_000)?.defaultModel).toBe('default');
    expect(readCachedAgentModels('claude', undefined, storage, 3_000)?.defaultModel).toBe('default');

    // 无基础缓存且 ACP 仅回显了本次探测参数时，去掉该回显的 defaultModel，避免错误标记「默认」角标。
    expect(normalizeProbedAgentModelsDefault(probedSonnet, 'sonnet', undefined).defaultModel).toBeUndefined();
    expect(normalizeProbedAgentModelsDefault(probedSonnet, 'sonnet', baseCatalog).defaultModel).toBe('default');
    expect(normalizeProbedAgentModelsDefault(baseCatalog, undefined, undefined).defaultModel).toBe('default');
  });
});

describe('model discovery fallback', () => {
  it('keeps successful ACP choices with an explicit warning on CLI/empty fallback', () => {
    const fallback = { models: [], reasoningEfforts: [], source: 'agent' as const };
    expect(reconcileAgentModels(fallback, result)).toMatchObject({ ...result, warning: expect.stringContaining('上次成功') });
  });
  it('accepts a fresh complete result instead of retaining outdated choices', () => {
    const fresh = { ...result, models: [{ id: 'new', name: 'New' }] };
    expect(reconcileAgentModels(fresh, result)).toBe(fresh);
  });
  it('uses CLI model choices when no successful ACP cache exists', () => {
    const fallback = { models: [{ id: 'cli-model', name: 'CLI model' }], reasoningEfforts: [], source: 'cli' as const };
    expect(reconcileAgentModels(fallback)).toBe(fallback);
  });
});
