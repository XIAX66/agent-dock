import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  COMPOSER_SEND_SHORTCUT_STORAGE_KEY,
  DEFAULT_COMPOSER_SEND_SHORTCUT,
  getComposerSendShortcut,
  isComposerSendShortcut,
  resetComposerPrefsForTest,
  setComposerSendShortcut,
  subscribeComposerSendShortcut
} from './composer-prefs';

afterEach(() => {
  vi.unstubAllGlobals();
  resetComposerPrefsForTest();
});

describe('composer-prefs 发送快捷键偏好', () => {
  it('校验合法值并拒绝非法值', () => {
    expect(isComposerSendShortcut('enter')).toBe(true);
    expect(isComposerSendShortcut('mod-enter')).toBe(true);
    expect(isComposerSendShortcut('button-only')).toBe(true);
    expect(isComposerSendShortcut('ctrl-enter')).toBe(false);
    expect(isComposerSendShortcut('')).toBe(false);
    expect(isComposerSendShortcut(null)).toBe(false);
  });

  it('默认为 enter，写入时持久化到 localStorage 并通知订阅者', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); }
    });

    expect(getComposerSendShortcut()).toBe(DEFAULT_COMPOSER_SEND_SHORTCUT);
    const onChange = vi.fn();
    const unsubscribe = subscribeComposerSendShortcut(onChange);

    setComposerSendShortcut('mod-enter');
    expect(getComposerSendShortcut()).toBe('mod-enter');
    expect(store.get(COMPOSER_SEND_SHORTCUT_STORAGE_KEY)).toBe('mod-enter');
    expect(onChange).toHaveBeenCalledTimes(1);

    // 重复写入相同值不触发多余通知
    setComposerSendShortcut('mod-enter');
    expect(onChange).toHaveBeenCalledTimes(1);

    setComposerSendShortcut('button-only');
    expect(getComposerSendShortcut()).toBe('button-only');
    expect(store.get(COMPOSER_SEND_SHORTCUT_STORAGE_KEY)).toBe('button-only');
    expect(onChange).toHaveBeenCalledTimes(2);

    unsubscribe();
  });

  it('localStorage 不可用时安全降级不抛错', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('SecurityError'); },
      setItem: () => { throw new Error('QuotaExceededError'); },
      removeItem: () => { throw new Error('SecurityError'); }
    });

    expect(() => setComposerSendShortcut('button-only')).not.toThrow();
    expect(getComposerSendShortcut()).toBe('button-only');
  });
});
