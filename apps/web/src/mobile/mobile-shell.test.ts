import { describe, expect, it, beforeEach } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveShellMode, SHELL_PHONE_MAX_WIDTH } from './shell-mode';
import { detectMobileKeyboardOpen } from './useKeyboardState';
import {
  classifySwipeAxis,
  computeRightSwipeQuoteOffset,
  shouldSnapSwipeRowOpen,
  shouldSuppressPostGestureClick,
  SWIPE_QUOTE_MAX_PX
} from './gestures';
import { useMobileSheetStore } from './sheet-store';
import { appRouteUrl, parseAppRoute } from '../session-url';
import { computeSelectionPopoverPosition } from '../selection-quote';

const mobileDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = dirname(mobileDir);

function fakeWindow(innerWidth: number, innerHeight: number, coarse = false) {
  return {
    innerWidth,
    innerHeight,
    matchMedia: (query: string) => ({
      matches:
        (query.includes('pointer: coarse') && coarse)
        || (query.includes(`max-width: ${SHELL_PHONE_MAX_WIDTH}px`) && innerWidth <= SHELL_PHONE_MAX_WIDTH)
        || (query.includes('max-height: 500px') && innerHeight <= 500 && (!query.includes('pointer: coarse') || coarse))
    }) as MediaQueryList
  };
}

describe('Mobile Shell v1 — Viewport Fork & Routing', () => {
  it('routes < 768px portrait & coarse landscape phones to PhoneShell, and >= 768px to DesktopShell', () => {
    expect(resolveShellMode(fakeWindow(375, 812, true))).toBe('phone');
    expect(resolveShellMode(fakeWindow(390, 844, true))).toBe('phone');
    expect(resolveShellMode(fakeWindow(767, 844, true))).toBe('phone');
    expect(resolveShellMode(fakeWindow(768, 1024, true))).toBe('desktop');
    expect(resolveShellMode(fakeWindow(1080, 1920, false))).toBe('desktop');
    expect(resolveShellMode(fakeWindow(1280, 800, false))).toBe('desktop');
    // Landscape phone with coarse pointer -> phone
    expect(resolveShellMode(fakeWindow(844, 390, true))).toBe('phone');
    // Short desktop window with fine pointer -> desktop
    expect(resolveShellMode(fakeWindow(844, 390, false))).toBe('desktop');
    // SSR / undefined -> deterministic desktop
    expect(resolveShellMode(undefined)).toBe('desktop');
  });

  it('parses and formats /inbox and /sessions mobile tab routes cleanly', () => {
    expect(parseAppRoute('/inbox')).toEqual({ kind: 'inbox' });
    expect(parseAppRoute('/inbox/')).toEqual({ kind: 'inbox' });
    expect(parseAppRoute('/sessions')).toEqual({ kind: 'sessions' });
    expect(parseAppRoute('/sessions/')).toEqual({ kind: 'sessions' });
    expect(appRouteUrl({ kind: 'inbox' })).toBe('/inbox');
    expect(appRouteUrl({ kind: 'sessions' })).toBe('/sessions');
    // Existing session route remains untouched
    expect(parseAppRoute('/sessions/ses_123')).toEqual({ kind: 'session', sessionId: 'ses_123' });
  });
});

describe('Mobile Shell v1 — Soft Keyboard Detection', () => {
  it('detects keyboard open from visualViewport shrink or focused composer input', () => {
    expect(detectMobileKeyboardOpen({ baselineHeight: 844, visualHeight: 844, focusedEditable: false })).toBe(false);
    expect(detectMobileKeyboardOpen({ baselineHeight: 844, visualHeight: 790, focusedEditable: false })).toBe(false);
    expect(detectMobileKeyboardOpen({ baselineHeight: 844, visualHeight: 540, focusedEditable: false })).toBe(true);
    expect(detectMobileKeyboardOpen({ baselineHeight: 844, visualHeight: 844, focusedEditable: true })).toBe(true);
  });
});

describe('Mobile Shell v1 — Touch Gesture State Machines', () => {
  it('locks gesture axis cleanly without hijacking vertical scroll', () => {
    expect(classifySwipeAxis(3, 4)).toBe('pending');
    expect(classifySwipeAxis(32, 6)).toBe('horizontal');
    expect(classifySwipeAxis(-32, 8)).toBe('horizontal');
    expect(classifySwipeAxis(6, 32)).toBe('vertical');
    expect(classifySwipeAxis(18, 18)).toBe('vertical');
  });

  it('computes damped right-swipe-to-quote offset and arm threshold', () => {
    const idle = computeRightSwipeQuoteOffset(0);
    expect(idle.offset).toBe(0);
    expect(idle.armed).toBe(false);

    const partial = computeRightSwipeQuoteOffset(30);
    expect(partial.offset).toBeCloseTo(24);
    expect(partial.armed).toBe(false);

    const armed = computeRightSwipeQuoteOffset(80);
    expect(armed.offset).toBeGreaterThanOrEqual(52);
    expect(armed.offset).toBeLessThanOrEqual(SWIPE_QUOTE_MAX_PX);
    expect(armed.armed).toBe(true);
  });

  it('decides left-swipe row snap open/close and trailing click suppression', () => {
    expect(shouldSnapSwipeRowOpen(0, -80, 148)).toBe(true);
    expect(shouldSnapSwipeRowOpen(0, -25, 148)).toBe(false);
    expect(shouldSnapSwipeRowOpen(-148, 110, 148)).toBe(false);
    expect(shouldSuppressPostGestureClick(2000, 1500)).toBe(true);
    expect(shouldSuppressPostGestureClick(2000, 2500)).toBe(false);
  });
});

describe('Mobile Shell v1 — Singleton SheetHost Layering Invariant', () => {
  beforeEach(() => {
    useMobileSheetStore.getState().closeSheet();
  });

  it('enforces single-sheet replacement and in-sheet drill-down stack without sheet stacking', () => {
    const store = useMobileSheetStore.getState();
    store.openSheet({ id: 'tray', title: 'Add', content: null });
    expect(useMobileSheetStore.getState().stack.map(f => f.id)).toEqual(['tray']);

    // Opening another root sheet replaces instead of stacking a second overlay
    store.openSheet({ id: 'switcher', title: 'Switch', detent: 'half', content: null });
    expect(useMobileSheetStore.getState().stack.map(f => f.id)).toEqual(['switcher']);
    expect(useMobileSheetStore.getState().detent).toBe('half');

    // Drill-down pushes onto the same sheet's internal stack
    store.pushSheet({ id: 'models', title: 'Model', content: null });
    expect(useMobileSheetStore.getState().stack.map(f => f.id)).toEqual(['switcher', 'models']);

    // Popping returns to parent inside the same sheet; second pop closes cleanly
    store.popSheet();
    expect(useMobileSheetStore.getState().stack.map(f => f.id)).toEqual(['switcher']);
    store.popSheet();
    expect(useMobileSheetStore.getState().stack).toEqual([]);
  });
});

describe('Mobile Shell v1 — Selection Quote Bottom Placement on Touch', () => {
  it('places popover below selection when preferPlacement is bottom to avoid iOS native bubble', () => {
    const pos = computeSelectionPopoverPosition({
      selectionRect: { top: 240, bottom: 268, left: 80, right: 260, width: 180, height: 28 },
      popoverSize: { width: 160, height: 44 },
      viewport: { width: 390, height: 844 },
      preferPlacement: 'bottom',
      gap: 14
    });
    expect(pos.placement).toBe('bottom');
    expect(pos.top).toBe(282);
  });
});

describe('Mobile Shell v1 — Performance, Isolation & Steward 2A Guards', () => {
  it('lazy-loads PhoneShell in App.tsx so desktop bundle avoids mounting mobile shell eagerly', () => {
    const appSrc = readFileSync(join(webSrcDir, 'App.tsx'), 'utf8');
    expect(appSrc).toContain("lazy(() => import('./mobile/PhoneShell'))");
    expect(appSrc).toContain("if (shellMode === 'phone')");
  });

  it('never mounts desktop-only heavy components inside PhoneShell', () => {
    const phoneSrc = readFileSync(join(mobileDir, 'PhoneShell.tsx'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    expect(phoneSrc).not.toContain('PaneHost');
    expect(phoneSrc).not.toContain('CompanionEdge');
    expect(phoneSrc).not.toContain('KittenBoardDock');
    expect(phoneSrc).not.toContain('BlockQuoteHover');
    expect(phoneSrc).not.toContain('TurnNavRail');
  });

  it('strictly hides managed steward ACP sessions from MobileSessionsPage', () => {
    const sessSrc = readFileSync(join(mobileDir, 'MobileSessionsPage.tsx'), 'utf8');
    expect(sessSrc).toContain('isStewardSession');
    expect(sessSrc).toContain('!isStewardSession(s)');
  });

  it('requires explicit confirmation before enabling Board Steward or auto-tracking in MobileStewardPage', () => {
    const stewardSrc = readFileSync(join(mobileDir, 'MobileStewardPage.tsx'), 'utf8');
    expect(stewardSrc).toContain('confirmed: true');
    expect(stewardSrc).toContain('StewardSessionTrace');
    expect(stewardSrc).toContain('mobile-steward-confirm-enable-btn');
    expect(stewardSrc).toContain('mobile-steward-confirm-autotrack-btn');
    expect(stewardSrc).toContain('mobile-steward-master-switch');
    expect(stewardSrc).toContain('mobile-steward-autotrack-switch');
    expect(stewardSrc).toContain('mobile-steward-regular-switch');
  });

  it('keeps mobile-shell.css free of heavy stacked backdrop-filter blurs, static will-change layers, and respects reduced motion', () => {
    const css = readFileSync(join(mobileDir, 'mobile-shell.css'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    expect(css).not.toContain('backdrop-filter');
    expect(css).toContain('prefers-reduced-motion: reduce');
    expect(css).toContain('.ui-phone-shell');
    // Only active-drag swipe rows may promote a temporary will-change layer (avoids GPU VRAM bloat & compositor stalls)
    const willChangeRules = [...css.matchAll(/([^{}]+)\{[^{}]*will-change\s*:/g)].map(m => m[1].trim());
    expect(willChangeRules.every(sel => sel.includes('[data-dragging="true"]'))).toBe(true);
  });

  it('never leaks native title attributes on icon buttons inside apps/web/src/mobile/', () => {
    const files = readdirSync(mobileDir).filter(f => f.endsWith('.tsx'));
    const offenders: string[] = [];
    const pat = /<button[^>]*\baria-label=[^>]*\btitle="/g;
    for (const file of files) {
      const src = readFileSync(join(mobileDir, file), 'utf8');
      if (pat.test(src)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it('integrates Multi-Node Federation cleanly into Mobile Shell (MobileNodesPage push, conditional session filter, dark active chip count contrast)', () => {
    const settingsSrc = readFileSync(join(mobileDir, 'MobileSettingsPage.tsx'), 'utf8');
    expect(settingsSrc).toContain('mobile-settings-nodes-row');
    expect(settingsSrc).toContain('onOpenNodes');
    expect(settingsSrc).toContain("settingsCategory: 'models-engines'");
    expect(settingsSrc).not.toContain("settingsCategory: 'models'");
    expect(settingsSrc).toContain('mobile-settings-assistant-row');
    expect(settingsSrc).toContain('mobile-settings-notifications-row');
    expect(settingsSrc).toContain("openAppDialog('notifications')");

    const phoneSrc = readFileSync(join(mobileDir, 'PhoneShell.tsx'), 'utf8');
    expect(phoneSrc).toContain("kind: 'nodes'");
    expect(phoneSrc).toContain('MobileNodesPage');

    const sessionsSrc = readFileSync(join(mobileDir, 'MobileSessionsPage.tsx'), 'utf8');
    expect(sessionsSrc).toContain('hasRemoteNodes');
    expect(sessionsSrc).toContain('mobile-sessions-node-filter');
    expect(sessionsSrc).toContain('mobile-session-node-badge');

    const nodesSrc = readFileSync(join(mobileDir, 'MobileNodesPage.tsx'), 'utf8');
    expect(nodesSrc).toContain('mobile-nodes-loopback-warning');
    expect(nodesSrc).toContain('mobile-nodes-copy-add-cmd');
    expect(nodesSrc).toContain('mobile-nodes-inbound-section');
    expect(nodesSrc).toContain('mobile-nodes-direct-mutual-switch');
    expect(nodesSrc).toContain('mobile-nodes-pair-bidirectional-switch');
    expect(nodesSrc).toContain('mobile-node-bidirectional-switch');
    expect(nodesSrc).not.toMatch(/<select[\s>]/i);
    expect(nodesSrc).not.toMatch(/type="checkbox"/i);

    expect(phoneSrc).toContain('inboundControllerCount');
    expect(phoneSrc).toContain('onlineInboundControllerCount');

    // Dark-mode active filter chip count contrast guard (inherits --accent-fg in lockstep via text-current)
    const workSrc = readFileSync(join(mobileDir, 'MobileWorkPage.tsx'), 'utf8');
    expect(workSrc).toContain('border-transparent bg-accent text-accent-fg');
    expect(workSrc).toContain("'text-current'");
  });

  it('anchors MobileTabBar inside PhoneShell via absolute positioning and wires navigationKey + blur recovery (Issue #136 guard)', () => {
    const tabBarSrc = readFileSync(join(mobileDir, 'MobileTabBar.tsx'), 'utf8');
    expect(tabBarSrc).toContain('ui-phone-tabbar absolute inset-x-0 bottom-0 z-40');
    expect(tabBarSrc).not.toContain('ui-phone-tabbar fixed');

    const phoneSrc = readFileSync(join(mobileDir, 'PhoneShell.tsx'), 'utf8');
    expect(phoneSrc).toContain('resetKey: navigationKey');
    expect(phoneSrc).toContain('navigationKey');
    expect(phoneSrc).toContain('blurActiveEditableElement');
    expect(phoneSrc).toContain('ui-phone-push-page absolute inset-0');
    expect(phoneSrc).not.toContain('ui-phone-push-page fixed');
  });
});
