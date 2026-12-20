import { describe, expect, it, vi } from 'vitest';
import { buildBoardCardContextMenuSpec } from '../board/board-card-menu';
import { searchSettingsItems } from '../settings/settings-registry';
import { evaluateContextMenuBypass, shouldBypassCustomContextMenu } from './escape-hatch';
import {
  isMovingTowardSubmenu,
  isPointInSafeTriangle,
  placeContextMenu,
  placeSubmenu
} from './placement';
import {
  CUSTOM_CONTEXT_MENU_STORAGE_KEY,
  loadCustomContextMenuEnabled,
  setCustomContextMenuEnabled
} from './prefs';
import { resolvePageBlankContextMenu } from './resolvers/page-blank';
import { normalizeContextMenuEntries, type ContextMenuEntry, type ContextMenuEnvironment } from './types';

const CJK_RE = /[\u4e00-\u9fff]/;

function makeMockElement(options: {
  tagName?: string;
  attrs?: Record<string, string>;
  matches?: string[];
} = {}): Element {
  const tagName = (options.tagName ?? 'DIV').toUpperCase();
  const attrs = options.attrs ?? {};
  const matchSet = new Set(options.matches ?? []);
  const el = {
    tagName,
    getAttribute: (name: string) => attrs[name] ?? null,
    closest: (selector: string) => {
      for (const part of selector.split(',').map(s => s.trim())) {
        if (matchSet.has(part)) return el;
        if (part.toUpperCase() === tagName) return el;
      }
      return null;
    },
    parentElement: null
  };
  return el as unknown as Element;
}

describe('context-menu placement & safe triangle', () => {
  it('places root menu in 4 quadrants and clamps inside viewport', () => {
    const vp = { width: 1200, height: 800 };
    const size = { width: 240, height: 200 };
    expect(placeContextMenu({ x: 100, y: 120 }, size, vp)).toEqual({
      left: 100,
      top: 120,
      flippedHorizontally: false,
      flippedVertically: false
    });
    expect(placeContextMenu({ x: 1100, y: 700 }, size, vp)).toEqual({
      left: 860,
      top: 500,
      flippedHorizontally: true,
      flippedVertically: true
    });
  });

  it('places submenu on right by default and flips to left near viewport edge', () => {
    const vp = { width: 1000, height: 700 };
    const subSize = { width: 220, height: 180 };

    const rightPlaced = placeSubmenu(
      { left: 100, right: 320, top: 200, bottom: 230 },
      subSize,
      vp
    );
    expect(rightPlaced.side).toBe('right');
    expect(rightPlaced.left).toBe(316); // 320 - 4 overlap
    expect(rightPlaced.top).toBe(194); // 200 - 6 padding

    const leftPlaced = placeSubmenu(
      { left: 760, right: 980, top: 600, bottom: 630 },
      subSize,
      vp
    );
    expect(leftPlaced.side).toBe('left');
    expect(leftPlaced.flippedVertically).toBe(true);
    expect(leftPlaced.left).toBe(544); // 760 - 220 + 4 overlap
    expect(leftPlaced.top + subSize.height).toBeLessThanOrEqual(vp.height - 8);
  });

  it('detects diagonal cursor movement inside submenu safe triangle', () => {
    expect(
      isPointInSafeTriangle(
        { x: 250, y: 220 },
        { x: 200, y: 210 },
        { x: 300, y: 160 },
        { x: 300, y: 320 }
      )
    ).toBe(true);

    expect(
      isPointInSafeTriangle(
        { x: 180, y: 220 },
        { x: 200, y: 210 },
        { x: 300, y: 160 },
        { x: 300, y: 320 }
      )
    ).toBe(false);

    const subRect = { left: 300, right: 520, top: 180, bottom: 340 };
    // Moving right-down toward submenu
    expect(isMovingTowardSubmenu({ x: 260, y: 225 }, { x: 220, y: 210 }, subRect, 'right')).toBe(true);
    // Moving left (away from right submenu) immediately exits corridor
    expect(isMovingTowardSubmenu({ x: 210, y: 225 }, { x: 220, y: 210 }, subRect, 'right')).toBe(false);
    // Moving straight down below triangle exits corridor
    expect(isMovingTowardSubmenu({ x: 220, y: 360 }, { x: 220, y: 210 }, subRect, 'right')).toBe(false);
  });
});

describe('context-menu entry normalization', () => {
  it('strips leading/trailing separators, collapses duplicates, drops empty submenus, and forbids 3-level nesting', () => {
    const noop = () => undefined;
    const raw: ContextMenuEntry[] = [
      { kind: 'separator' },
      { kind: 'item', id: 'a', label: 'A', onSelect: noop },
      { kind: 'separator' },
      { kind: 'separator' },
      { kind: 'submenu', id: 'empty-sub', label: 'Empty', entries: [{ kind: 'separator' }] },
      {
        kind: 'submenu',
        id: 'valid-sub',
        label: 'Valid',
        entries: [
          { kind: 'separator' },
          { kind: 'item', id: 's1', label: 'S1', onSelect: noop },
          {
            // Illegal 3rd level submenu must be flattened
            kind: 'submenu',
            id: 'level3',
            label: 'Level3',
            entries: [{ kind: 'item', id: 'l3', label: 'L3', onSelect: noop }]
          },
          { kind: 'separator' }
        ]
      },
      { kind: 'separator' }
    ];

    const normalized = normalizeContextMenuEntries(raw);
    expect(normalized.map(e => e.kind)).toEqual(['item', 'separator', 'submenu']);
    const sub = normalized[2];
    expect(sub?.kind).toBe('submenu');
    if (sub?.kind === 'submenu') {
      expect(sub.entries.map(e => (e.kind === 'item' ? e.id : e.kind))).toEqual(['s1', 'l3']);
    }
  });
});

describe('context-menu prefs store', () => {
  it('defaults to enabled and persists toggles cleanly', () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, v); },
      removeItem: (k: string) => { map.delete(k); }
    };
    expect(loadCustomContextMenuEnabled(storage)).toBe(true);
    setCustomContextMenuEnabled(false, storage);
    expect(map.get(CUSTOM_CONTEXT_MENU_STORAGE_KEY)).toBe('false');
    expect(loadCustomContextMenuEnabled(storage)).toBe(false);
    setCustomContextMenuEnabled(true, storage);
    expect(loadCustomContextMenuEnabled(storage)).toBe(true);
  });
});

describe('four-layer escape hatch & Decision 1 (native_on_insecure_input)', () => {
  const plainDiv = makeMockElement({ tagName: 'DIV' });
  const textInput = makeMockElement({ tagName: 'INPUT', attrs: { type: 'text' }, matches: ['input'] });
  const passwordInput = makeMockElement({ tagName: 'INPUT', attrs: { type: 'password' }, matches: ['input'] });
  const nativeMarked = makeMockElement({ tagName: 'DIV', matches: ['[data-context-menu="native"]'] });
  const videoEl = makeMockElement({ tagName: 'VIDEO', matches: ['video'] });
  const antdPopup = makeMockElement({ tagName: 'DIV', matches: ['.ant-select-dropdown'] });

  const base = {
    enabled: true,
    shiftKey: false,
    target: plainDiv,
    lastPointerType: 'mouse',
    isElectron: false,
    isSecureContext: true,
    isTouchViewport: false
  };

  it('handles disabled setting, Shift+Right-Click, touch, and DOM exemptions', () => {
    expect(evaluateContextMenuBypass(base)).toBeNull();
    expect(evaluateContextMenuBypass({ ...base, enabled: false })).toBe('disabled');
    expect(evaluateContextMenuBypass({ ...base, shiftKey: true })).toBe('shift-key');
    expect(evaluateContextMenuBypass({ ...base, lastPointerType: 'touch' })).toBe('touch-or-mobile');
    expect(evaluateContextMenuBypass({ ...base, isTouchViewport: true })).toBe('touch-or-mobile');
    expect(evaluateContextMenuBypass({ ...base, target: nativeMarked })).toBe('native-attr');
    expect(evaluateContextMenuBypass({ ...base, target: passwordInput })).toBe('password-or-credential');
    expect(evaluateContextMenuBypass({ ...base, target: videoEl })).toBe('media-or-iframe');
    expect(evaluateContextMenuBypass({ ...base, target: antdPopup })).toBe('antd-popup');
  });

  it('strictly implements Decision 1 (native_on_insecure_input)', () => {
    // LAN HTTP (non-secure, non-Electron) + editable input -> bypass to native browser menu
    expect(
      evaluateContextMenuBypass({
        ...base,
        target: textInput,
        isSecureContext: false,
        isElectron: false
      })
    ).toBe('insecure-editable');

    // LAN HTTP + non-editable content -> custom menu still works!
    expect(
      shouldBypassCustomContextMenu({
        ...base,
        target: plainDiv,
        isSecureContext: false,
        isElectron: false
      })
    ).toBe(false);

    // HTTPS / localhost + editable input -> custom menu!
    expect(
      shouldBypassCustomContextMenu({
        ...base,
        target: textInput,
        isSecureContext: true,
        isElectron: false
      })
    ).toBe(false);

    // Electron (even if isSecureContext false) + editable input -> custom menu!
    expect(
      shouldBypassCustomContextMenu({
        ...base,
        target: textInput,
        isSecureContext: false,
        isElectron: true
      })
    ).toBe(false);
  });
});

describe('Decision 2 (page blank light_useful), BoardCard shared menu & Settings search', () => {
  const makeEnv = (overrides: Partial<ContextMenuEnvironment> = {}): ContextMenuEnvironment => ({
    locale: 'zh-CN',
    resolvedTheme: 'light',
    isRestricted: false,
    isElectron: false,
    isSecureContext: true,
    larkConfigured: false,
    onNewSession: vi.fn(),
    onToggleTheme: vi.fn(),
    onOpenSettings: vi.fn(),
    notify: vi.fn(),
    findSessionScope: () => undefined,
    ...overrides
  });

  it('builds exact 2 groups, 6 items for page blank area and hides New Chat when restricted', () => {
    const zhLight = resolvePageBlankContextMenu({ point: { x: 50, y: 50 }, env: makeEnv() });
    const items = zhLight.entries.filter(e => e.kind === 'item');
    expect(items).toHaveLength(6);
    expect(items.map(i => i.label)).toEqual([
      '返回',
      '前进',
      '重新加载',
      '新建会话',
      '切换为深色模式',
      '打开设置'
    ]);

    const enDarkRestricted = resolvePageBlankContextMenu({
      point: { x: 50, y: 50 },
      env: makeEnv({ locale: 'en-US', resolvedTheme: 'dark', isRestricted: true })
    });
    const enItems = enDarkRestricted.entries.filter(e => e.kind === 'item');
    expect(enItems).toHaveLength(5);
    expect(enItems.map(i => i.label)).toEqual([
      'Back',
      'Forward',
      'Reload',
      'Switch to Light Mode',
      'Open Settings'
    ]);
    for (const item of enItems) {
      expect(CJK_RE.test(item.label)).toBe(false);
    }
  });

  it('builds BoardCard context menu with 2-level Move to Column submenu and zero CJK in en-US', () => {
    const spec = buildBoardCardContextMenuSpec({
      item: {
        id: 'item_1',
        boardId: 'board_1',
        columnId: 'col_doing',
        entityKind: 'session',
        entityId: 'ses_1',
        position: '0001',
        pinned: false,
        tags: [],
        manualOverride: true,
        virtual: false,
        addedBy: 'web',
        createdAt: '2026-12-20T00:00:00Z',
        updatedAt: '2026-12-20T00:00:00Z',
        live: {
          title: 'Build feature',
          visualState: 'running',
          activity: 'Running tests',
          adopted: false,
          updatedAt: '2026-12-20T00:00:00Z'
        }
      },
      columns: [
        { id: 'col_todo', boardId: 'board_1', name: '待办', color: 'zinc', position: '0001', collapsed: false, onDropAction: 'none', createdAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-20T00:00:00Z', items: [] },
        { id: 'col_doing', boardId: 'board_1', name: '进行中', color: 'blue', position: '0002', collapsed: false, onDropAction: 'none', createdAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-20T00:00:00Z', items: [] },
        { id: 'col_done', boardId: 'board_1', name: '已完成', color: 'emerald', position: '0003', collapsed: false, onDropAction: 'none', createdAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-20T00:00:00Z', items: [] }
      ],
      selected: false,
      handlers: {
        onOpenDrawer: vi.fn(),
        onAskKitten: vi.fn(),
        onTogglePin: vi.fn(),
        onToggleSelect: vi.fn(),
        onMoveToColumn: vi.fn(),
        onRemove: vi.fn(),
        onResetOverride: vi.fn()
      },
      point: { x: 100, y: 100 },
      locale: 'en-US'
    });

    const moveSub = spec.entries.find(e => e.kind === 'submenu' && e.id === 'board-move-column');
    expect(moveSub?.kind).toBe('submenu');
    if (moveSub?.kind === 'submenu') {
      expect(moveSub.entries).toHaveLength(3);
      const current = moveSub.entries.find(e => e.kind === 'item' && e.id === 'board-move-col_doing');
      expect(current?.kind === 'item' && current.disabled).toBe(true);
    }
    for (const entry of spec.entries) {
      if (entry.kind === 'item' || entry.kind === 'submenu') {
        expect(CJK_RE.test(entry.label), `Board menu en-US leaked CJK: ${entry.label}`).toBe(false);
      }
    }
  });

  it('indexes custom-context-menu setting in bilingual Settings search', () => {
    const zhHits = searchSettingsItems('右键菜单', { locale: 'zh-CN' });
    expect(zhHits[0]?.id).toBe('custom-context-menu');
    expect(zhHits[0]?.category).toBe('general');

    const enHits = searchSettingsItems('context menu', { locale: 'en-US' });
    expect(enHits[0]?.id).toBe('custom-context-menu');
    expect(CJK_RE.test(enHits[0]?.title ?? '')).toBe(false);
    expect(CJK_RE.test(enHits[0]?.description ?? '')).toBe(false);
  });
});
