import { describe, expect, it, vi } from 'vitest';
import { clearCachedAgentModels, readCachedAgentModels, readInitialAgentModels, writeCachedAgentModels, reconcileAgentModels } from './model-cache';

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
