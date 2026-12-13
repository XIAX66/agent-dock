import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  COMPOSER_EDITOR_MODE_STORAGE_KEY,
  COMPOSER_SEND_SHORTCUT_STORAGE_KEY,
  DEFAULT_COMPOSER_EDITOR_MODE,
  DEFAULT_COMPOSER_SEND_SHORTCUT,
  createComposerPrefsStore,
  getComposerEditorMode,
  getComposerSendShortcut,
  isComposerEditorMode,
  isComposerSendShortcut,
  resetComposerPrefsForTest,
  setComposerEditorMode,
  setComposerSendShortcut,
  subscribeComposerEditorMode,
  subscribeComposerSendShortcut,
  type ComposerPrefsBroadcastChannelLike
} from './composer-prefs';

afterEach(() => {
  vi.unstubAllGlobals();
  resetComposerPrefsForTest();
});

function createTwoTabHarness(options: { storageAvailable: boolean }) {
  const storageMap = new Map<string, string>();
  const setItemCalls: Array<{ key: string; value: string }> = [];
  const storageListeners = new Map<string, Array<(event: { key: string | null; newValue?: string | null }) => void>>();
  const broadcastListeners = new Map<string, Array<(event: { data: unknown }) => void>>();
  const pendingDeliveries: Array<{ target: string; deliver: () => void }> = [];
  const postedMessages: Array<{ from: string; data: unknown }> = [];

  const makeStorage = (tabId: string) => options.storageAvailable
    ? {
        getItem: (key: string) => storageMap.get(key) ?? null,
        setItem: (key: string, value: string) => {
          setItemCalls.push({ key, value });
          storageMap.set(key, value);
          // 模拟浏览器异步派发 storage 事件给其它标签页
          for (const [otherTab, listeners] of storageListeners.entries()) {
            if (otherTab === tabId) continue;
            for (const listener of listeners) {
              pendingDeliveries.push({
                target: otherTab,
                deliver: () => listener({ key, newValue: value })
              });
            }
          }
        },
        removeItem: (key: string) => { storageMap.delete(key); }
      }
    : {
        getItem: () => { throw new Error('SecurityError'); },
        setItem: () => { throw new Error('QuotaExceededError'); },
        removeItem: () => { throw new Error('SecurityError'); }
      };

  const makeChannel = (tabId: string): ComposerPrefsBroadcastChannelLike => ({
    postMessage(data: unknown) {
      postedMessages.push({ from: tabId, data });
      for (const [otherTab, listeners] of broadcastListeners.entries()) {
        if (otherTab === tabId) continue;
        for (const listener of listeners) {
          pendingDeliveries.push({
            target: otherTab,
            deliver: () => listener({ data })
          });
        }
      }
    },
    addEventListener(_type, listener) {
      const list = broadcastListeners.get(tabId) ?? [];
      list.push(listener);
      broadcastListeners.set(tabId, list);
    }
  });

  const makeAddStorageListener = (tabId: string) => (listener: (event: { key: string | null; newValue?: string | null }) => void) => {
    const list = storageListeners.get(tabId) ?? [];
    list.push(listener);
    storageListeners.set(tabId, list);
    return () => {
      const idx = list.indexOf(listener);
      if (idx >= 0) list.splice(idx, 1);
    };
  };

  const tabA = createComposerPrefsStore({
    tabId: 'tab-a',
    getStorage: () => makeStorage('tab-a'),
    createBroadcastChannel: () => makeChannel('tab-a'),
    addStorageListener: makeAddStorageListener('tab-a')
  });
  const tabB = createComposerPrefsStore({
    tabId: 'tab-b',
    getStorage: () => makeStorage('tab-b'),
    createBroadcastChannel: () => makeChannel('tab-b'),
    addStorageListener: makeAddStorageListener('tab-b')
  });

  // 订阅以激活跨标签监听
  const unsubA1 = tabA.subscribeSendShortcut(() => undefined);
  const unsubA2 = tabA.subscribeEditorMode(() => undefined);
  const unsubB1 = tabB.subscribeSendShortcut(() => undefined);
  const unsubB2 = tabB.subscribeEditorMode(() => undefined);

  return {
    tabA,
    tabB,
    storageMap,
    setItemCalls,
    postedMessages,
    pendingDeliveries,
    drainAll() {
      while (pendingDeliveries.length > 0) {
        pendingDeliveries.shift()!.deliver();
      }
    },
    drainReverse() {
      while (pendingDeliveries.length > 0) {
        pendingDeliveries.pop()!.deliver();
      }
    },
    dispose() {
      unsubA1();
      unsubA2();
      unsubB1();
      unsubB2();
    }
  };
}

describe('composer-prefs 发送快捷键偏好', () => {
  it('校验合法值并拒绝非法值', () => {
    expect(isComposerSendShortcut('enter')).toBe(true);
    expect(isComposerSendShortcut('mod-enter')).toBe(true);
    expect(isComposerSendShortcut('button-only')).toBe(true);
    expect(isComposerSendShortcut('ctrl-enter')).toBe(false);
    expect(isComposerSendShortcut('')).toBe(false);
    expect(isComposerSendShortcut(null)).toBe(false);
  });

  it('默认为 enter，写入时持久化到 localStorage 并通知订阅者，重复写入相同值不写盘也不广播', () => {
    const store = new Map<string, string>();
    const setItem = vi.fn((key: string, value: string) => { store.set(key, value); });
    const postMessage = vi.fn();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem,
      removeItem: (key: string) => { store.delete(key); }
    });
    vi.stubGlobal('BroadcastChannel', class {
      postMessage = postMessage;
      addEventListener() {}
      close() {}
    });

    expect(getComposerSendShortcut()).toBe(DEFAULT_COMPOSER_SEND_SHORTCUT);
    const onChange = vi.fn();
    const unsubscribe = subscribeComposerSendShortcut(onChange);

    setComposerSendShortcut('mod-enter');
    expect(getComposerSendShortcut()).toBe('mod-enter');
    expect(store.get(COMPOSER_SEND_SHORTCUT_STORAGE_KEY)).toBe('mod-enter');
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledTimes(1);

    // 重复写入相同值不触发多余写盘、广播或通知
    setComposerSendShortcut('mod-enter');
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledTimes(1);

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

describe('composer-prefs 输入模式偏好', () => {
  it('校验合法值并拒绝非法值', () => {
    expect(isComposerEditorMode('rich')).toBe(true);
    expect(isComposerEditorMode('plain')).toBe(true);
    expect(isComposerEditorMode('markdown')).toBe(false);
    expect(isComposerEditorMode('')).toBe(false);
    expect(isComposerEditorMode(null)).toBe(false);
  });

  it('默认为 rich，写入时持久化到 localStorage 并通知订阅者', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); }
    });

    expect(getComposerEditorMode()).toBe(DEFAULT_COMPOSER_EDITOR_MODE);
    const onChange = vi.fn();
    const unsubscribe = subscribeComposerEditorMode(onChange);

    setComposerEditorMode('plain');
    expect(getComposerEditorMode()).toBe('plain');
    expect(store.get(COMPOSER_EDITOR_MODE_STORAGE_KEY)).toBe('plain');
    expect(onChange).toHaveBeenCalledTimes(1);

    // 重复写入相同值不触发多余通知
    setComposerEditorMode('plain');
    expect(onChange).toHaveBeenCalledTimes(1);

    setComposerEditorMode('rich');
    expect(getComposerEditorMode()).toBe('rich');
    expect(store.get(COMPOSER_EDITOR_MODE_STORAGE_KEY)).toBe('rich');
    expect(onChange).toHaveBeenCalledTimes(2);

    unsubscribe();
  });

  it('localStorage 不可用时安全降级不抛错', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('SecurityError'); },
      setItem: () => { throw new Error('QuotaExceededError'); },
      removeItem: () => { throw new Error('SecurityError'); }
    });

    expect(() => setComposerEditorMode('plain')).not.toThrow();
    expect(getComposerEditorMode()).toBe('plain');
  });
});

describe('composer-prefs 跨标签页交错修改收敛性', () => {
  it('localStorage 可用时，旧的 storage/BroadcastChannel 通知不会覆盖较新的本地选择', () => {
    const h = createTwoTabHarness({ storageAvailable: true });
    // 初始两标签页均为 mod-enter
    h.tabA.setSendShortcut('mod-enter');
    h.drainAll();
    expect(h.tabA.getSendShortcut()).toBe('mod-enter');
    expect(h.tabB.getSendShortcut()).toBe('mod-enter');

    // A 改为 enter（通知排队中未送达 B），同时 B 改为 button-only
    h.tabA.setSendShortcut('enter');
    h.tabB.setSendShortcut('button-only');
    // 排空所有排队中的跨标签通知（包括 A 的旧值 enter）
    h.drainAll();

    // 最终 A、B 与 localStorage 全部收敛为最新持久化值 button-only
    expect(h.storageMap.get(COMPOSER_SEND_SHORTCUT_STORAGE_KEY)).toBe('button-only');
    expect(h.tabA.getSendShortcut()).toBe('button-only');
    expect(h.tabB.getSendShortcut()).toBe('button-only');
    h.dispose();
  });

  it('localStorage 可用时，另一标签已切到 plain 且通知未送达前，本标签选 plain 仅对账不重复写盘或广播', () => {
    const h = createTwoTabHarness({ storageAvailable: true });
    h.tabA.setEditorMode('plain');
    const writesAfterA = h.setItemCalls.length;
    const broadcastsAfterA = h.postedMessages.length;

    // 此时 B 内存仍为 rich，但 localStorage 已被 A 写成 plain；B 点击 plain
    h.tabB.setEditorMode('plain');
    expect(h.tabB.getEditorMode()).toBe('plain');
    expect(h.setItemCalls.length).toBe(writesAfterA);
    expect(h.postedMessages.length).toBe(broadcastsAfterA);

    h.drainAll();
    expect(h.tabA.getEditorMode()).toBe('plain');
    expect(h.tabB.getEditorMode()).toBe('plain');
    h.dispose();
  });

  it('localStorage 不可用（隐私模式）时，基于版本全序的广播回退在交错与乱序投递下仍能收敛', () => {
    const h = createTwoTabHarness({ storageAvailable: false });
    h.tabA.setSendShortcut('mod-enter');
    h.drainAll();

    // A 与 B 在未收到对方消息前并发修改（相同 Lamport clock，按 tabId 全序裁决）
    h.tabA.setSendShortcut('enter');
    h.tabB.setSendShortcut('button-only');
    // 故意按逆序投递，验证乱序通知不会破坏收敛性
    h.drainReverse();

    expect(h.tabA.getSendShortcut()).toBe(h.tabB.getSendShortcut());
    expect(h.tabA.getSendShortcut()).toBe('button-only');

    // 同样验证 editorMode 并发修改收敛
    h.tabA.setEditorMode('plain');
    h.tabB.setEditorMode('rich');
    h.drainReverse();
    expect(h.tabA.getEditorMode()).toBe(h.tabB.getEditorMode());
    h.dispose();
  });
});
