import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface EffectRecord {
  deps: readonly unknown[] | undefined;
  cleanup: (() => void) | void;
}

const hookRuntime = {
  index: 0,
  effects: [] as EffectRecord[],
  pending: [] as Array<() => void>,
  reset() {
    this.unmount();
    this.index = 0;
    this.effects = [];
    this.pending = [];
  },
  render(fn: () => void) {
    this.index = 0;
    this.pending = [];
    fn();
    for (const run of this.pending) run();
    this.pending = [];
  },
  unmount() {
    for (const record of this.effects) {
      if (typeof record.cleanup === 'function') record.cleanup();
      record.cleanup = undefined;
    }
    this.effects = [];
  }
};

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useEffect(effect: () => (() => void) | void, deps?: readonly unknown[]) {
      const idx = hookRuntime.index++;
      const prev = hookRuntime.effects[idx];
      if (!prev) {
        const record: EffectRecord = { deps, cleanup: undefined };
        hookRuntime.effects[idx] = record;
        hookRuntime.pending.push(() => {
          record.cleanup = effect();
        });
      } else if (depsChanged(prev.deps, deps)) {
        const prevCleanup = prev.cleanup;
        prev.deps = deps;
        hookRuntime.pending.push(() => {
          if (typeof prevCleanup === 'function') prevCleanup();
          prev.cleanup = effect();
        });
      }
    }
  };
});

import { BASE_DOCUMENT_TITLE, formatDocumentTitle, resolveInstanceBadge, useDocumentTitle } from './useDocumentTitle';

function createTrackedDocument(initialTitle = BASE_DOCUMENT_TITLE) {
  let currentTitle = initialTitle;
  const writes: string[] = [];
  const doc = {
    visibilityState: 'visible' as DocumentVisibilityState,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn()
  };
  Object.defineProperty(doc, 'title', {
    configurable: true,
    enumerable: true,
    get() {
      return currentTitle;
    },
    set(value: string) {
      currentTitle = value;
      writes.push(value);
    }
  });
  return { doc: doc as unknown as Document, writes };
}

describe('useDocumentTitle: 静态标题角标与无闪回防抖动', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    hookRuntime.reset();
  });

  afterEach(() => {
    hookRuntime.reset();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('formatDocumentTitle 正确输出基础标题与静态 (N) 徽标', () => {
    expect(formatDocumentTitle()).toBe('AgentDock');
    expect(formatDocumentTitle('部署排查')).toBe('部署排查 - AgentDock');
    expect(formatDocumentTitle('部署排查', { unreadCount: 2, badgeEnabled: false })).toBe('部署排查 - AgentDock');
    expect(formatDocumentTitle('部署排查', { unreadCount: 0, badgeEnabled: true })).toBe('部署排查 - AgentDock');
    expect(formatDocumentTitle('部署排查', { unreadCount: -3, badgeEnabled: true })).toBe('部署排查 - AgentDock');
    expect(formatDocumentTitle('部署排查', { unreadCount: Number.NaN, badgeEnabled: true })).toBe('部署排查 - AgentDock');
    expect(formatDocumentTitle('部署排查', { unreadCount: 2, badgeEnabled: true })).toBe('(2) 部署排查 - AgentDock');
    expect(formatDocumentTitle(undefined, { unreadCount: 1, badgeEnabled: true })).toBe('(1) AgentDock');
    expect(formatDocumentTitle('兼容别名', { unreadCount: 3, flashEnabled: true })).toBe('(3) 兼容别名 - AgentDock');
  });

  it('后台标签页有未读提醒时仅显示静态 (N) 标题，绝不启动 setInterval 闪烁', () => {
    const { doc, writes } = createTrackedDocument();
    Object.defineProperty(doc, 'visibilityState', { value: 'hidden', configurable: true });
    const setIntervalSpy = vi.fn();
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', {
      setInterval: setIntervalSpy,
      clearInterval: vi.fn(),
      matchMedia: vi.fn(() => ({ matches: false }))
    });

    hookRuntime.render(() => useDocumentTitle('代码审查', { unreadCount: 1, badgeEnabled: true }));
    expect(doc.title).toBe('(1) 代码审查 - AgentDock');
    expect(writes).toEqual(['(1) 代码审查 - AgentDock']);

    // 即使长时间停留在后台标签页，也不应存在任何定时器写入或交替闪烁
    vi.advanceTimersByTime(60_000);
    expect(setIntervalSpy).not.toHaveBeenCalled();
    expect(doc.title).toBe('(1) 代码审查 - AgentDock');
    expect(writes).toEqual(['(1) 代码审查 - AgentDock']);
  });

  it('依赖变化时直接覆盖目标标题，绝不在 effect cleanup 中闪回 base；仅真正卸载时恢复', () => {
    const { doc, writes } = createTrackedDocument();
    vi.stubGlobal('document', doc);

    // 初始 1 条后台提醒
    hookRuntime.render(() => useDocumentTitle('会话 A', { unreadCount: 1, badgeEnabled: true }));
    expect(writes).toEqual(['(1) 会话 A - AgentDock']);

    // 未读数从 1 变 2：直接写入 (2)，绝不能先闪回 '会话 A - AgentDock'
    hookRuntime.render(() => useDocumentTitle('会话 A', { unreadCount: 2, badgeEnabled: true }));
    expect(writes).toEqual([
      '(1) 会话 A - AgentDock',
      '(2) 会话 A - AgentDock'
    ]);

    // 标题自动更新为新会话名：直接写入新带徽标标题，绝不闪回 base
    hookRuntime.render(() => useDocumentTitle('会话 A（已命名）', { unreadCount: 2, badgeEnabled: true }));
    expect(writes).toEqual([
      '(1) 会话 A - AgentDock',
      '(2) 会话 A - AgentDock',
      '(2) 会话 A（已命名） - AgentDock'
    ]);

    // 相同标题重渲染不产生冗余写入
    hookRuntime.render(() => useDocumentTitle('会话 A（已命名）', { unreadCount: 2, badgeEnabled: true }));
    expect(writes).toHaveLength(3);

    // 清零提醒后直接恢复原标题
    hookRuntime.render(() => useDocumentTitle('会话 A（已命名）', { unreadCount: 0, badgeEnabled: true }));
    expect(writes).toEqual([
      '(1) 会话 A - AgentDock',
      '(2) 会话 A - AgentDock',
      '(2) 会话 A（已命名） - AgentDock',
      '会话 A（已命名） - AgentDock'
    ]);

    // 仅在真正 unmount 时恢复 BASE_DOCUMENT_TITLE
    hookRuntime.unmount();
    expect(doc.title).toBe(BASE_DOCUMENT_TITLE);
    expect(writes.at(-1)).toBe(BASE_DOCUMENT_TITLE);
  });

  it('关闭 badgeEnabled 时立即回到基础标题', () => {
    const { doc, writes } = createTrackedDocument();
    vi.stubGlobal('document', doc);

    hookRuntime.render(() => useDocumentTitle('会话 B', { unreadCount: 3, badgeEnabled: true }));
    hookRuntime.render(() => useDocumentTitle('会话 B', { unreadCount: 3, badgeEnabled: false }));
    expect(doc.title).toBe('会话 B - AgentDock');
    expect(writes).toEqual([
      '(3) 会话 B - AgentDock',
      '会话 B - AgentDock'
    ]);
  });

  it('resolveInstanceBadge 与 formatDocumentTitle 正确处理本机、远端主机与 ?appLabel= 参数', () => {
    const store = new Map<string, string>();
    const sessionStorageMock = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); }
    };

    // 1. 本机默认不显示角标
    vi.stubGlobal('window', {
      location: { hostname: '127.0.0.1', host: '127.0.0.1:4310', search: '' },
      sessionStorage: sessionStorageMock
    });
    expect(resolveInstanceBadge()).toEqual({ label: '', isRemote: false, host: '127.0.0.1:4310' });

    // 2. 显式 ?appLabel= 写入 sessionStorage 并截断至 24 字符
    vi.stubGlobal('window', {
      location: { hostname: 'localhost', host: 'localhost:4310', search: '?appLabel=Staging-SG-Node-0123456789' },
      sessionStorage: sessionStorageMock
    });
    const fromQuery = resolveInstanceBadge();
    expect(fromQuery).toEqual({ label: 'Staging-SG-Node-01234567', isRemote: false, host: 'localhost:4310' });

    // 3. 后续无 query 刷新仍复用 sessionStorage 标签
    vi.stubGlobal('window', {
      location: { hostname: 'localhost', host: 'localhost:4310', search: '' },
      sessionStorage: sessionStorageMock
    });
    expect(resolveInstanceBadge().label).toBe('Staging-SG-Node-01234567');

    // 4. 远端主机无 sessionStorage 时自动展示 hostname
    store.clear();
    vi.stubGlobal('window', {
      location: { hostname: 'dev-sg.example.com', host: 'dev-sg.example.com:4310', search: '' },
      sessionStorage: sessionStorageMock
    });
    expect(resolveInstanceBadge()).toEqual({ label: 'dev-sg.example.com', isRemote: true, host: 'dev-sg.example.com:4310' });
    expect(formatDocumentTitle('部署排查', { instanceLabel: 'SG-Prod', unreadCount: 2, badgeEnabled: true })).toBe('(2) 部署排查 - AgentDock [SG-Prod]');
    expect(formatDocumentTitle(undefined, { instanceLabel: 'SG-Prod' })).toBe('AgentDock [SG-Prod]');
  });
});
