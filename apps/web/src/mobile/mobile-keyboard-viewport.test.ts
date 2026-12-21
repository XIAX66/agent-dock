import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeVisualViewportShellLayout,
  resetDocumentScroll,
  useVisualViewportShell
} from '../useVisualViewportShell';
import {
  createInitialMobileKeyboardState,
  detectMobileKeyboardOpen,
  reconcileMobileKeyboardState,
  useKeyboardState
} from './useKeyboardState';

describe('computeVisualViewportShellLayout — iOS Safari viewport shell geometry', () => {
  it('releases inline height & transform back to CSS 100dvh when idle or matching container height', () => {
    expect(computeVisualViewportShellLayout({
      visualHeight: 844,
      visualOffsetTop: 0,
      visualScale: 1,
      containerHeight: 844,
      innerHeight: 844,
      hasFocusedEditable: false
    })).toEqual({
      height: '',
      transform: '',
      shouldResetScroll: true
    });

    // Residual iOS visualViewport.offsetTop after keyboard dismiss MUST NOT push full-height shell off-screen
    expect(computeVisualViewportShellLayout({
      visualHeight: 844,
      visualOffsetTop: 220,
      visualScale: 1,
      containerHeight: 844,
      innerHeight: 844,
      hasFocusedEditable: false
    })).toEqual({
      height: '',
      transform: '',
      shouldResetScroll: true
    });

    // Safari bottom toolbar re-expanded (#root 100dvh = 715) while stale vv.height still reports 844
    expect(computeVisualViewportShellLayout({
      visualHeight: 844,
      visualOffsetTop: 0,
      visualScale: 1,
      containerHeight: 715,
      innerHeight: 844,
      hasFocusedEditable: false
    })).toEqual({
      height: '',
      transform: '',
      shouldResetScroll: true
    });
  });

  it('pins visualHeight and clamps translateY(offsetTop) inside #root during iOS overlay keyboard', () => {
    // Normal overlay keyboard: container 844, vv.height 500, offsetTop 260 -> bottom = 760 <= 844
    expect(computeVisualViewportShellLayout({
      visualHeight: 500,
      visualOffsetTop: 260,
      visualScale: 1,
      containerHeight: 844,
      innerHeight: 844,
      hasFocusedEditable: true
    })).toEqual({
      height: '500px',
      transform: 'translateY(260px)',
      shouldResetScroll: false
    });

    // iOS rubber-band overscroll: offsetTop 420 + vv.height 500 = 920 > 844 -> clamped to 344
    expect(computeVisualViewportShellLayout({
      visualHeight: 500,
      visualOffsetTop: 420,
      visualScale: 1,
      containerHeight: 844,
      innerHeight: 844,
      hasFocusedEditable: true
    })).toEqual({
      height: '500px',
      transform: 'translateY(344px)',
      shouldResetScroll: false
    });

    // Zero offsetTop omits transform completely (never emits translateY(0px))
    expect(computeVisualViewportShellLayout({
      visualHeight: 500,
      visualOffsetTop: 0,
      visualScale: 1,
      containerHeight: 844,
      innerHeight: 844,
      hasFocusedEditable: true
    })).toEqual({
      height: '500px',
      transform: '',
      shouldResetScroll: false
    });
  });

  it('clears stale offsetTop on settled dismissal even when #root height lags behind Safari toolbar', () => {
    expect(computeVisualViewportShellLayout({
      visualHeight: 715,
      visualOffsetTop: 129,
      visualScale: 1,
      containerHeight: 844,
      innerHeight: 844,
      hasFocusedEditable: false,
      settledDismissal: true
    })).toEqual({
      height: '715px',
      transform: '',
      shouldResetScroll: true
    });
  });

  it('clears inline styles when page is pinch-zoomed or focus-zoomed (scale != 1)', () => {
    expect(computeVisualViewportShellLayout({
      visualHeight: 600,
      visualOffsetTop: 90,
      visualScale: 1.14,
      containerHeight: 844,
      innerHeight: 844,
      hasFocusedEditable: true
    })).toEqual({
      height: '',
      transform: '',
      shouldResetScroll: false
    });
  });

  it('resets residual window.scrollY and root scrollTop cleanly without redundant scrollTo in steady state', () => {
    const scrollTo = vi.fn();
    const docEl = { scrollTop: 0, scrollLeft: 0 };
    const body = { scrollTop: 0, scrollLeft: 0 };

    // Steady state: no-op
    expect(resetDocumentScroll(
      { scrollX: 0, scrollY: 0, pageXOffset: 0, pageYOffset: 0, scrollTo },
      { documentElement: docEl as unknown as HTMLElement, body: body as unknown as HTMLElement }
    )).toBe(false);
    expect(scrollTo).not.toHaveBeenCalled();

    // Residual scrollY & scrollTop: resets everything
    docEl.scrollTop = 84;
    body.scrollTop = 24;
    expect(resetDocumentScroll(
      { scrollX: 0, scrollY: 120, pageXOffset: 0, pageYOffset: 120, scrollTo },
      { documentElement: docEl as unknown as HTMLElement, body: body as unknown as HTMLElement }
    )).toBe(true);
    expect(scrollTo).toHaveBeenCalledWith(0, 0);
    expect(docEl.scrollTop).toBe(0);
    expect(body.scrollTop).toBe(0);

    // Forced reset (residual visualViewport.offsetTop > 0 even when scrollY === 0)
    scrollTo.mockClear();
    expect(resetDocumentScroll(
      { scrollX: 0, scrollY: 0, pageXOffset: 0, pageYOffset: 0, scrollTo },
      { documentElement: docEl as unknown as HTMLElement, body: body as unknown as HTMLElement },
      true
    )).toBe(true);
    expect(scrollTo).toHaveBeenCalledWith(0, 0);
  });
});

describe('reconcileMobileKeyboardState — iOS soft keyboard timing sequences', () => {
  it('handles focus -> resize shrink -> blur-before-resize cleanly', () => {
    let state = createInitialMobileKeyboardState(844, 390);

    // 1. Focus composer
    state = reconcileMobileKeyboardState(state, {
      visualHeight: 844,
      visualWidth: 390,
      innerHeight: 844,
      clientHeight: 844,
      focusedEditable: true,
      anyEditableFocused: true,
      trigger: 'focusin'
    }).state;
    expect(state.keyboardOpen).toBe(true);

    // 2. iOS keyboard shrinks visualViewport to 500
    state = reconcileMobileKeyboardState(state, {
      visualHeight: 500,
      visualWidth: 390,
      innerHeight: 844,
      clientHeight: 844,
      focusedEditable: true,
      anyEditableFocused: true,
      trigger: 'viewport'
    }).state;
    expect(state.keyboardOpen).toBe(true);
    expect(state.sawViewportShrink).toBe(true);

    // 3. focusout arrives BEFORE visualViewport finishes expanding (60ms check)
    state = reconcileMobileKeyboardState(state, {
      visualHeight: 520,
      visualWidth: 390,
      innerHeight: 844,
      clientHeight: 844,
      focusedEditable: false,
      anyEditableFocused: false,
      trigger: 'focusout-check'
    }).state;
    expect(state.keyboardOpen).toBe(true);

    // 4. visualViewport finishes expanding back to 844 -> bottom nav immediately recovers
    state = reconcileMobileKeyboardState(state, {
      visualHeight: 844,
      visualWidth: 390,
      innerHeight: 844,
      clientHeight: 844,
      focusedEditable: false,
      anyEditableFocused: false,
      trigger: 'viewport'
    }).state;
    expect(state.keyboardOpen).toBe(false);
    expect(state.baselineHeight).toBe(844);
  });

  it('handles resize-before-blur (iOS keyboard Done/hide button leaving activeElement focused)', () => {
    let state = createInitialMobileKeyboardState(844, 390);

    state = reconcileMobileKeyboardState(state, {
      visualHeight: 844,
      visualWidth: 390,
      innerHeight: 844,
      focusedEditable: true,
      anyEditableFocused: true,
      trigger: 'focusin'
    }).state;

    state = reconcileMobileKeyboardState(state, {
      visualHeight: 500,
      visualWidth: 390,
      innerHeight: 844,
      focusedEditable: true,
      anyEditableFocused: true,
      trigger: 'viewport'
    }).state;
    expect(state.keyboardOpen).toBe(true);

    // iOS keyboard closes (vv.height rebounds 500 -> 844) while document.activeElement STILL points to textarea
    const rebound = reconcileMobileKeyboardState(state, {
      visualHeight: 844,
      visualWidth: 390,
      innerHeight: 844,
      focusedEditable: true,
      anyEditableFocused: true,
      trigger: 'viewport'
    });
    expect(rebound.state.keyboardOpen).toBe(false);
    expect(rebound.shouldBlurLingeringEditable).toBe(true);
  });

  it('does NOT falsely dismiss keyboard on minor emoji/predictive bar height adjustments (60px)', () => {
    let state = createInitialMobileKeyboardState(844, 390);
    state = reconcileMobileKeyboardState(state, {
      visualHeight: 844,
      visualWidth: 390,
      innerHeight: 844,
      focusedEditable: true,
      anyEditableFocused: true,
      trigger: 'focusin'
    }).state;
    state = reconcileMobileKeyboardState(state, {
      visualHeight: 440,
      visualWidth: 390,
      innerHeight: 844,
      focusedEditable: true,
      anyEditableFocused: true,
      trigger: 'viewport'
    }).state;
    const emojiToggle = reconcileMobileKeyboardState(state, {
      visualHeight: 500,
      visualWidth: 390,
      innerHeight: 844,
      focusedEditable: true,
      anyEditableFocused: true,
      trigger: 'viewport'
    });
    expect(emojiToggle.state.keyboardOpen).toBe(true);
    expect(emojiToggle.shouldBlurLingeringEditable).toBe(false);
  });

  it('recovers cleanly under iOS Safari toolbar drift (844 -> 500 -> 715 = 129px delta)', () => {
    let state = createInitialMobileKeyboardState(844, 390);

    // Focus + keyboard shrink
    state = reconcileMobileKeyboardState(state, {
      visualHeight: 844,
      visualWidth: 390,
      innerHeight: 844,
      focusedEditable: true,
      anyEditableFocused: true,
      trigger: 'focusin'
    }).state;
    state = reconcileMobileKeyboardState(state, {
      visualHeight: 500,
      visualWidth: 390,
      innerHeight: 844,
      focusedEditable: true,
      anyEditableFocused: true,
      trigger: 'viewport'
    }).state;
    expect(state.keyboardOpen).toBe(true);

    // Dismiss keyboard: Safari bottom toolbar re-appears so vv.height settles to 715 while window.innerHeight lags at 844!
    // Rebound from 500 -> 715 (+215px, within 180px toolbar band of 844) must immediately restore bottom nav and recalibrate baseline.
    const dismissed = reconcileMobileKeyboardState(state, {
      visualHeight: 715,
      visualWidth: 390,
      innerHeight: 844,
      clientHeight: 844,
      focusedEditable: false,
      anyEditableFocused: false,
      trigger: 'viewport'
    });
    expect(dismissed.state.keyboardOpen).toBe(false);
    expect(dismissed.state.baselineHeight).toBe(715);

    // Even if resize events were dropped and only settled-unfocused fires at 715, baseline still recalibrates cleanly
    let drifted = createInitialMobileKeyboardState(844, 390);
    drifted = { ...drifted, keyboardOpen: true };
    const settled = reconcileMobileKeyboardState(drifted, {
      visualHeight: 715,
      visualWidth: 390,
      innerHeight: 844,
      clientHeight: 844,
      focusedEditable: false,
      anyEditableFocused: false,
      trigger: 'settled-unfocused'
    });
    expect(settled.state.keyboardOpen).toBe(false);
    expect(settled.state.baselineHeight).toBe(715);
  });

  it('recovers immediately on navigation/back when focused composer unmounted without focusout', () => {
    let state = createInitialMobileKeyboardState(844, 390);
    state = reconcileMobileKeyboardState(state, {
      visualHeight: 844,
      visualWidth: 390,
      innerHeight: 844,
      focusedEditable: true,
      anyEditableFocused: true,
      trigger: 'focusin'
    }).state;
    expect(state.keyboardOpen).toBe(true);

    // Composer unmounts on tab/route switch -> navigation reconcile sees no editable focused
    const navRecovered = reconcileMobileKeyboardState(state, {
      visualHeight: 844,
      visualWidth: 390,
      innerHeight: 844,
      focusedEditable: false,
      anyEditableFocused: false,
      trigger: 'navigation'
    });
    expect(navRecovered.state.keyboardOpen).toBe(false);
  });

  it('recalibrates baseline cleanly on portrait <-> landscape orientation change without false keyboard lock', () => {
    let state = createInitialMobileKeyboardState(844, 390);
    // Rotate to landscape (844x390): height drops from 844 to 390, width changes 390 -> 844
    const landscape = reconcileMobileKeyboardState(state, {
      visualHeight: 390,
      visualWidth: 844,
      innerHeight: 390,
      focusedEditable: false,
      anyEditableFocused: false,
      trigger: 'orientation'
    });
    expect(landscape.state.keyboardOpen).toBe(false);
    expect(landscape.state.baselineHeight).toBe(390);
  });

  it('preserves detectMobileKeyboardOpen pure helper contract including dismissedByViewport & unfocusedSettled', () => {
    expect(detectMobileKeyboardOpen({ baselineHeight: 844, visualHeight: 844, focusedEditable: true })).toBe(true);
    expect(detectMobileKeyboardOpen({ baselineHeight: 844, visualHeight: 844, focusedEditable: true, dismissedByViewport: true })).toBe(false);
    expect(detectMobileKeyboardOpen({ baselineHeight: 844, visualHeight: 540, focusedEditable: false })).toBe(true);
    expect(detectMobileKeyboardOpen({ baselineHeight: 844, visualHeight: 540, focusedEditable: false, unfocusedSettled: true })).toBe(false);
  });
});

/* ---------- Lightweight DOM + VisualViewport Harness for React Hook Lifecycle Tests ---------- */

type ListenerFn = (event: unknown) => void;

class FakeTarget {
  private map = new Map<string, Set<ListenerFn>>();

  addEventListener(type: string, fn: ListenerFn): void {
    let set = this.map.get(type);
    if (!set) {
      set = new Set();
      this.map.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: ListenerFn): void {
    this.map.get(type)?.delete(fn);
  }

  dispatch(type: string, event: Record<string, unknown> = {}): void {
    const set = this.map.get(type);
    if (!set) return;
    for (const fn of [...set]) fn({ type, ...event });
  }

  listenerCount(type?: string): number {
    if (type) return this.map.get(type)?.size ?? 0;
    let total = 0;
    for (const set of this.map.values()) total += set.size;
    return total;
  }
}

class FakeElement extends FakeTarget {
  nodeType = 1;
  tagName: string;
  parentNode: FakeElement | null = null;
  parentElement: FakeElement | null = null;
  childNodes: FakeElement[] = [];
  ownerDocument: FakeDocument;
  style: Record<string, string> = { height: '', transform: '' };
  attrs = new Map<string, string>();
  clientHeight = 844;
  scrollTop = 0;
  scrollLeft = 0;
  isConnected = true;
  blurCalls = 0;

  constructor(tagName: string, ownerDocument: FakeDocument) {
    super();
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
  }

  get firstChild(): FakeElement | null {
    return this.childNodes[0] ?? null;
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentNode = this;
    child.parentElement = this;
    child.isConnected = this.isConnected;
    this.childNodes.push(child);
    return child;
  }

  insertBefore(child: FakeElement, ref: FakeElement | null): FakeElement {
    child.parentNode = this;
    child.parentElement = this;
    child.isConnected = this.isConnected;
    if (!ref) {
      this.childNodes.push(child);
    } else {
      const idx = this.childNodes.indexOf(ref);
      if (idx >= 0) this.childNodes.splice(idx, 0, child);
      else this.childNodes.push(child);
    }
    return child;
  }

  removeChild(child: FakeElement): FakeElement {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    child.parentElement = null;
    child.isConnected = false;
    return child;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  closest(selector: string): FakeElement | null {
    const parts = selector.split(',').map(s => s.trim());
    let cur: FakeElement | null = this;
    while (cur) {
      for (const part of parts) {
        if (part.startsWith('[') && part.endsWith(']')) {
          const attr = part.slice(1, -1);
          if (cur.attrs.has(attr)) return cur;
        }
      }
      cur = cur.parentElement;
    }
    return null;
  }

  focus(): void {
    this.ownerDocument.activeElement = this;
    this.ownerDocument.dispatch('focusin', { target: this });
  }

  blur(): void {
    this.blurCalls += 1;
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
      this.ownerDocument.dispatch('focusout', { target: this });
    }
  }
}

class FakeDocument extends FakeTarget {
  nodeType = 9;
  documentElement: FakeElement;
  body: FakeElement;
  activeElement: FakeElement | null;
  defaultView: FakeWindow | null = null;
  visibilityState: DocumentVisibilityState = 'visible';

  constructor() {
    super();
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createTextNode(text: string): Record<string, unknown> {
    return { nodeType: 3, nodeValue: text, parentNode: null };
  }
}

class FakeVisualViewport extends FakeTarget {
  height = 844;
  width = 390;
  offsetTop = 0;
  scale = 1;
}

class FakeHtmlIFrameElement extends FakeElement {}

class FakeWindow extends FakeTarget {
  innerHeight = 844;
  innerWidth = 390;
  scrollX = 0;
  scrollY = 0;
  pageXOffset = 0;
  pageYOffset = 0;
  visualViewport: FakeVisualViewport;
  scrollToCalls: Array<[number, number]> = [];
  HTMLElement = FakeElement;
  HTMLIFrameElement = FakeHtmlIFrameElement;
  Element = FakeElement;

  constructor(vv: FakeVisualViewport) {
    super();
    this.visualViewport = vv;
  }

  scrollTo(x: number, y: number): void {
    this.scrollToCalls.push([x, y]);
    this.scrollX = x;
    this.scrollY = y;
    this.pageXOffset = x;
    this.pageYOffset = y;
  }
}

describe('useKeyboardState & useVisualViewportShell — React hook integration & zero-leak lifecycle', () => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevElement = globalThis.Element;
  const prevHtmlElement = globalThis.HTMLElement;
  const prevHtmlIFrameElement = globalThis.HTMLIFrameElement;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  const prevActFlag = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;

  let fakeDoc: FakeDocument;
  let fakeVv: FakeVisualViewport;
  let fakeWin: FakeWindow;
  let rootContainer: FakeElement;
  let reactRoot: Root | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    fakeDoc = new FakeDocument();
    fakeVv = new FakeVisualViewport();
    fakeWin = new FakeWindow(fakeVv);
    fakeDoc.defaultView = fakeWin;
    rootContainer = fakeDoc.createElement('div');
    rootContainer.clientHeight = 844;
    fakeDoc.body.appendChild(rootContainer);

    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    (globalThis as unknown as { window: unknown }).window = fakeWin;
    (globalThis as unknown as { document: unknown }).document = fakeDoc;
    (globalThis as unknown as { Element: unknown }).Element = FakeElement;
    (globalThis as unknown as { HTMLElement: unknown }).HTMLElement = FakeElement;
    (globalThis as unknown as { HTMLIFrameElement: unknown }).HTMLIFrameElement = FakeHtmlIFrameElement;
    (globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = (cb: () => void) =>
      setTimeout(cb, 16) as unknown as number;
    (globalThis as unknown as { cancelAnimationFrame: unknown }).cancelAnimationFrame = (id: number) =>
      clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
  });

  afterEach(() => {
    if (reactRoot) {
      act(() => {
        reactRoot!.unmount();
      });
      reactRoot = null;
    }
    vi.useRealTimers();
    (globalThis as unknown as { window: unknown }).window = prevWindow;
    (globalThis as unknown as { document: unknown }).document = prevDocument;
    (globalThis as unknown as { Element: unknown }).Element = prevElement;
    (globalThis as unknown as { HTMLElement: unknown }).HTMLElement = prevHtmlElement;
    (globalThis as unknown as { HTMLIFrameElement: unknown }).HTMLIFrameElement = prevHtmlIFrameElement;
    (globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = prevRaf;
    (globalThis as unknown as { cancelAnimationFrame: unknown }).cancelAnimationFrame = prevCancelRaf;
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevActFlag;
  });

  it('recovers keyboardOpen, inline shell styles, and residual scrollY/offsetTop across all iOS dismissal flows without listener leaks', () => {
    const snapshots: Array<{ keyboardOpen: boolean; visualViewportHeight: number }> = [];
    let shellNode: FakeElement | null = null;

    function Harness({ navKey }: { navKey: string }) {
      const shellRef = useVisualViewportShell<HTMLDivElement>({ resetKey: navKey });
      const kb = useKeyboardState(true, { navigationKey: navKey });
      snapshots.push(kb);
      return createElement('div', {
        ref: (node: HTMLDivElement | null) => {
          shellNode = node as unknown as FakeElement | null;
          shellRef(node);
        },
        'data-kb-open': kb.keyboardOpen ? 'true' : undefined
      });
    }

    const composerCard = fakeDoc.createElement('div');
    composerCard.setAttribute('data-composer-card', '');
    const textarea = fakeDoc.createElement('textarea');
    composerCard.appendChild(textarea);
    fakeDoc.body.appendChild(composerCard);

    reactRoot = createRoot(rootContainer as unknown as Element);
    act(() => {
      reactRoot!.render(createElement(Harness, { navKey: 'chat:0:s1:0' }));
    });

    expect(snapshots.at(-1)?.keyboardOpen).toBe(false);
    expect(shellNode!.style.height).toBe('');
    expect(shellNode!.style.transform).toBe('');

    // Flow A: Focus composer -> iOS keyboard shrinks viewport to 500 & shifts offsetTop to 240 & scrollY to 120
    act(() => {
      textarea.focus();
      fakeVv.height = 500;
      fakeVv.offsetTop = 240;
      fakeWin.scrollY = 120;
      fakeWin.pageYOffset = 120;
      fakeVv.dispatch('resize');
      fakeVv.dispatch('scroll');
    });
    expect(snapshots.at(-1)?.keyboardOpen).toBe(true);
    expect(shellNode!.style.height).toBe('500px');
    expect(shellNode!.style.transform).toBe('translateY(240px)');

    // Dismiss keyboard with residual offsetTop=200 & Safari toolbar drift (vv.height=715, innerHeight lags 844)
    act(() => {
      textarea.blur();
      fakeVv.height = 715;
      fakeVv.offsetTop = 200;
      fakeVv.dispatch('resize');
      vi.advanceTimersByTime(550);
    });
    expect(snapshots.at(-1)?.keyboardOpen).toBe(false);
    expect(shellNode!.style.transform).toBe('');
    expect(fakeWin.scrollY).toBe(0);
    expect(fakeWin.scrollToCalls.length).toBeGreaterThan(0);

    // Restore full height (844) -> shell clears inline height completely back to CSS 100dvh
    act(() => {
      fakeVv.height = 844;
      fakeVv.offsetTop = 0;
      fakeVv.dispatch('resize');
    });
    expect(shellNode!.style.height).toBe('');
    expect(shellNode!.style.transform).toBe('');

    // Flow B: Resize-before-blur (iOS keyboard hide key leaves textarea focused)
    act(() => {
      textarea.focus();
      fakeVv.height = 500;
      fakeVv.offsetTop = 200;
      fakeVv.dispatch('resize');
    });
    expect(snapshots.at(-1)?.keyboardOpen).toBe(true);

    const blurBefore = textarea.blurCalls;
    act(() => {
      fakeVv.height = 844;
      fakeVv.offsetTop = 180;
      fakeVv.dispatch('resize');
      vi.advanceTimersByTime(550);
    });
    expect(textarea.blurCalls).toBeGreaterThan(blurBefore);
    expect(snapshots.at(-1)?.keyboardOpen).toBe(false);
    expect(shellNode!.style.height).toBe('');
    expect(shellNode!.style.transform).toBe('');

    // Flow C: Unmount while focused (tab / route switch) WITHOUT focusout event
    act(() => {
      textarea.focus();
      fakeVv.height = 500;
      fakeVv.offsetTop = 160;
      fakeVv.dispatch('resize');
    });
    expect(snapshots.at(-1)?.keyboardOpen).toBe(true);

    act(() => {
      // Simulate DOM unmount without focusout: activeElement becomes body / detached
      composerCard.removeChild(textarea);
      fakeDoc.activeElement = fakeDoc.body;
      fakeVv.height = 844;
      fakeVv.offsetTop = 90;
      reactRoot!.render(createElement(Harness, { navKey: 'sessions:0:s1:0' }));
      vi.advanceTimersByTime(550);
    });
    expect(snapshots.at(-1)?.keyboardOpen).toBe(false);
    expect(shellNode!.style.height).toBe('');
    expect(shellNode!.style.transform).toBe('');
    expect(fakeWin.scrollY).toBe(0);

    // Flow D: Unmount hooks -> ZERO dangling listeners from useKeyboardState / useVisualViewportShell
    // (React 19 createRoot attaches one document-level selectionchange listener per document.)
    act(() => {
      reactRoot!.unmount();
      reactRoot = null;
    });
    expect(fakeVv.listenerCount()).toBe(0);
    expect(fakeWin.listenerCount()).toBe(0);
    expect(fakeDoc.listenerCount('focusin')).toBe(0);
    expect(fakeDoc.listenerCount('focusout')).toBe(0);
    expect(fakeDoc.listenerCount('visibilitychange')).toBe(0);
    expect(fakeDoc.listenerCount('click')).toBe(0);
  });
});
