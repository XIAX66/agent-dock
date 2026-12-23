import { act, createElement, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimelineTurn } from './timeline';
import { resolveTickVisual, TurnNavRail } from './TurnNavRail';
import { useTimelineAutoScroll } from './useTimelineAutoScroll';

class MiniEventTarget {
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatchEvent(event: Record<string, unknown> & { type: string; bubbles?: boolean }): boolean {
    let cur: MiniNode | null = this as unknown as MiniNode;
    const bubbles = event.bubbles ?? true;
    while (cur) {
      const set = cur.listeners.get(event.type);
      if (set) {
        event.currentTarget = cur;
        for (const listener of [...set]) {
          listener(event);
        }
      }
      if (!bubbles) break;
      if (cur instanceof MiniNode) {
        cur = cur.parentNode ?? (cur === cur.ownerDocument.documentElement ? (cur.ownerDocument as unknown as MiniNode) : null);
      } else {
        break;
      }
    }
    return true;
  }
}

class MiniNode extends MiniEventTarget {
  nodeType: number;
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  ownerDocument: MiniDocument;

  constructor(nodeType: number, ownerDocument: MiniDocument) {
    super();
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
  }

  appendChild<T extends MiniNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends MiniNode>(child: T, refNode: MiniNode | null): T {
    if (!refNode) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(refNode);
    child.parentNode = this;
    if (idx === -1) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }

  removeChild<T extends MiniNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  contains(other: MiniNode | null): boolean {
    let cur: MiniNode | null = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  set textContent(value: string) {
    this.childNodes = value ? [this.ownerDocument.createTextNode(value)] : [];
  }

  get textContent(): string {
    return this.childNodes.map(c => c.textContent).join('');
  }
}

class MiniText extends MiniNode {
  data: string;
  constructor(data: string, ownerDocument: MiniDocument) {
    super(3, ownerDocument);
    this.data = data;
  }
  override get textContent(): string {
    return this.data;
  }
  override set textContent(value: string) {
    this.data = value;
  }
}

class MiniElement extends MiniNode {
  tagName: string;
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  clientWidth = 0;
  clientHeight = 0;
  scrollHeight = 0;
  scrollTop = 0;
  offsetHeight = 104;
  tabIndex = 0;
  disabled = false;
  rect: { top: number; bottom: number; left: number; right: number; width: number; height: number } = {
    top: 0,
    bottom: 0,
    left: 0,
    right: 0,
    width: 0,
    height: 0
  };
  onScrollTo?: (options: { top?: number; behavior?: string }) => void;

  constructor(tagName: string, ownerDocument: MiniDocument) {
    super(1, ownerDocument);
    this.tagName = tagName.toUpperCase();
  }

  get parentElement(): MiniElement | null {
    return this.parentNode instanceof MiniElement ? this.parentNode : null;
  }

  get firstElementChild(): MiniElement | null {
    return (this.childNodes.find(n => n instanceof MiniElement) as MiniElement | undefined) ?? null;
  }

  setAttribute(name: string, value: string): void {
    const str = String(value);
    this.attributes.set(name, str);
    if (name === 'tabindex') this.tabIndex = Number(str);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  getBoundingClientRect() {
    return this.rect;
  }

  scrollIntoView(): void {}

  scrollTo(options: { top?: number; behavior?: string }): void {
    if (typeof options.top === 'number') {
      this.scrollTop = options.top;
    }
    this.onScrollTo?.(options);
  }

  focus(): void {
    const prev = this.ownerDocument.activeElement;
    if (prev && prev !== this) {
      prev.dispatchEvent({ type: 'blur', target: prev, relatedTarget: this, bubbles: false });
      prev.dispatchEvent({ type: 'focusout', target: prev, relatedTarget: this, bubbles: true });
    }
    this.ownerDocument.activeElement = this;
    this.dispatchEvent({ type: 'focus', target: this, bubbles: false });
    this.dispatchEvent({ type: 'focusin', target: this, bubbles: true });
  }

  querySelectorAll(selector: string): MiniElement[] {
    const results: MiniElement[] = [];
    const visit = (node: MiniNode) => {
      for (const child of node.childNodes) {
        if (child instanceof MiniElement) {
          if (matchesSelector(child, selector)) results.push(child);
          visit(child);
        }
      }
    };
    visit(this);
    return results;
  }

  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function matchesSelector(el: MiniElement, selector: string): boolean {
  const attrMatch = selector.match(/^\[([^\]=]+)(?:="([^"]*)")?\]$/);
  if (!attrMatch) return false;
  const [, attrName, attrVal] = attrMatch;
  const actual = el.getAttribute(attrName!);
  if (actual === null) return false;
  return attrVal === undefined ? true : actual === attrVal;
}

class MiniDocument extends MiniEventTarget {
  body: MiniElement;
  documentElement: MiniElement;
  activeElement: MiniElement | null = null;
  defaultView: Record<string, unknown> | null = null;

  constructor() {
    super();
    this.documentElement = new MiniElement('html', this);
    this.body = new MiniElement('body', this);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string): MiniElement {
    return new MiniElement(tag, this);
  }

  createElementNS(_ns: string, tag: string): MiniElement {
    return new MiniElement(tag, this);
  }

  createTextNode(text: string): MiniText {
    return new MiniText(text, this);
  }

  createComment(text: string): MiniText {
    return new MiniText(text, this);
  }
}

function makeTurn(turnId: string, prompt: string, reply = 'ok'): TimelineTurn {
  return {
    turnId,
    terminal: true,
    taskStatus: 'completed',
    sentAt: '2026-12-16T10:00:00.000Z',
    completedAt: '2026-12-16T10:00:05.000Z',
    sections: [
      {
        kind: 'event',
        turnId,
        terminal: true,
        final: false,
        taskStatus: 'completed',
        event: {
          id: `${turnId}-u`,
          sequence: 1,
          timestamp: '2026-12-16T10:00:00.000Z',
          type: 'text',
          data: { role: 'user', text: prompt }
        }
      },
      {
        kind: 'event',
        turnId,
        terminal: true,
        final: true,
        taskStatus: 'completed',
        event: {
          id: `${turnId}-a`,
          sequence: 2,
          timestamp: '2026-12-16T10:00:05.000Z',
          type: 'text',
          data: { role: 'assistant', text: reply }
        }
      }
    ]
  };
}

let doc: MiniDocument;
let root: Root | null = null;
let resizeObservers: Array<{ target: MiniElement | null; cb: () => void }> = [];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  doc = new MiniDocument();
  resizeObservers = [];

  class MockResizeObserver {
    private cb: () => void;
    private entry = { target: null as MiniElement | null, cb: () => {} };
    constructor(cb: () => void) {
      this.cb = cb;
      this.entry.cb = cb;
      resizeObservers.push(this.entry);
    }
    observe(target: MiniElement) {
      this.entry.target = target;
    }
    disconnect() {
      this.entry.target = null;
    }
  }

  const fakeWindow = new MiniEventTarget() as unknown as Record<string, unknown>;
  fakeWindow.document = doc;
  fakeWindow.HTMLIFrameElement = class HTMLIFrameElement {};
  fakeWindow.setTimeout = globalThis.setTimeout.bind(globalThis);
  fakeWindow.clearTimeout = globalThis.clearTimeout.bind(globalThis);
  fakeWindow.matchMedia = () => ({ matches: false });
  doc.defaultView = fakeWindow;

  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', fakeWindow);
  vi.stubGlobal('HTMLElement', MiniElement);
  vi.stubGlobal('Element', MiniElement);
  vi.stubGlobal('Node', MiniNode);
  vi.stubGlobal('ResizeObserver', MockResizeObserver);
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
    globalThis.setTimeout(() => cb(performance.now()), 0)
  );
  vi.stubGlobal('cancelAnimationFrame', (id: number) => globalThis.clearTimeout(id));
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
  vi.unstubAllGlobals();
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
});

function createWrapperAndContainer(width: number, height: number) {
  const wrapper = doc.createElement('div');
  wrapper.clientWidth = width;
  wrapper.clientHeight = height;
  wrapper.rect = { top: 0, bottom: height, left: 0, right: width, width, height };

  const container = doc.createElement('div');
  container.clientWidth = width;
  container.clientHeight = height;
  container.scrollHeight = 2000;
  container.scrollTop = 1600;
  container.rect = { top: 0, bottom: height, left: 0, right: width, width, height };

  const content = doc.createElement('div');
  container.appendChild(content);
  wrapper.appendChild(container);
  doc.body.appendChild(wrapper);

  return { wrapper, container, content };
}

describe('TurnNavRail component interactions', () => {
  it('hides when wrapper width < 840px and appears once resized to >= 840px', async () => {
    const { wrapper, container } = createWrapperAndContainer(839, 600);
    const mountHost = doc.createElement('div');
    wrapper.appendChild(mountHost);

    const turns = [makeTurn('t-1', '第一轮'), makeTurn('t-2', '第二轮'), makeTurn('t-3', '第三轮')];
    root = createRoot(mountHost as unknown as HTMLElement);

    await act(async () => {
      root!.render(
        createElement(TurnNavRail, {
          sessionId: 's-1',
          turns,
          containerRef: { current: container as unknown as HTMLDivElement },
          wrapperRef: { current: wrapper as unknown as HTMLDivElement },
          sessionBusy: false,
          isFollowing: true,
          onPauseFollowing: () => {}
        })
      );
    });

    expect(mountHost.querySelector('[data-testid="turn-nav-rail"]')).toBeNull();

    // 调整容器宽度到 840px 并触发 ResizeObserver
    wrapper.clientWidth = 840;
    await act(async () => {
      for (const ro of resizeObservers) {
        if (ro.target === wrapper) ro.cb();
      }
    });

    expect(mountHost.querySelector('[data-testid="turn-nav-rail"]')).not.toBeNull();
    expect(mountHost.querySelectorAll('[data-turn-id]')).toHaveLength(3);
  });

  it('hides when there are fewer than 3 navigable turns', async () => {
    const { wrapper, container } = createWrapperAndContainer(1024, 600);
    const mountHost = doc.createElement('div');
    wrapper.appendChild(mountHost);

    root = createRoot(mountHost as unknown as HTMLElement);
    const props = {
      sessionId: 's-2',
      containerRef: { current: container as unknown as HTMLDivElement },
      wrapperRef: { current: wrapper as unknown as HTMLDivElement },
      sessionBusy: false,
      isFollowing: true,
      onPauseFollowing: () => {}
    };

    await act(async () => {
      root!.render(
        createElement(TurnNavRail, {
          ...props,
          turns: [makeTurn('t-1', '第一轮'), makeTurn('t-2', '第二轮')]
        })
      );
    });
    expect(mountHost.querySelector('[data-testid="turn-nav-rail"]')).toBeNull();

    await act(async () => {
      root!.render(
        createElement(TurnNavRail, {
          ...props,
          turns: [makeTurn('t-1', '第一轮'), makeTurn('t-2', '第二轮'), makeTurn('t-3', '第三轮')]
        })
      );
    });
    expect(mountHost.querySelector('[data-testid="turn-nav-rail"]')).not.toBeNull();
  });

  it('supports roving tabIndex keyboard navigation and renders preview popover with non-tooltip region role', async () => {
    const { wrapper, container } = createWrapperAndContainer(1024, 700);
    const mountHost = doc.createElement('div');
    wrapper.appendChild(mountHost);

    const turns = [
      makeTurn('t-1', '轮次一'),
      makeTurn('t-2', '轮次二'),
      makeTurn('t-3', '轮次三'),
      makeTurn('t-4', '轮次四'),
      makeTurn('t-5', '轮次五')
    ];

    root = createRoot(mountHost as unknown as HTMLElement);
    await act(async () => {
      root!.render(
        createElement(TurnNavRail, {
          sessionId: 's-3',
          turns,
          containerRef: { current: container as unknown as HTMLDivElement },
          wrapperRef: { current: wrapper as unknown as HTMLDivElement },
          sessionBusy: false,
          isFollowing: true,
          onPauseFollowing: () => {}
        })
      );
    });

    const getTicks = () => [1, 2, 3, 4, 5].map(i => mountHost.querySelector(`[data-testid="turn-nav-tick-${i}"]`)!);
    // 只有当前活跃刻度（#5）为 tabIndex=0，其余为 -1
    expect(getTicks().map(t => t.tabIndex)).toEqual([-1, -1, -1, -1, 0]);

    // 聚焦当前刻度应弹出预览浮层，且语义为 role="region" 而非 role="tooltip"
    await act(async () => {
      getTicks()[4]!.focus();
    });
    const popover = mountHost.querySelector('[data-testid="turn-nav-popover"]');
    expect(popover).not.toBeNull();
    expect(popover!.getAttribute('role')).toBe('region');

    // ArrowUp 从 #5 移动到 #4
    await act(async () => {
      getTicks()[4]!.dispatchEvent({
        type: 'keydown',
        key: 'ArrowUp',
        preventDefault: () => {},
        target: getTicks()[4]
      });
    });
    expect(getTicks().map(t => t.tabIndex)).toEqual([-1, -1, -1, 0, -1]);
    expect(doc.activeElement).toBe(getTicks()[3]);

    // Home 移动到 #1
    await act(async () => {
      getTicks()[3]!.dispatchEvent({
        type: 'keydown',
        key: 'Home',
        preventDefault: () => {},
        target: getTicks()[3]
      });
    });
    expect(getTicks().map(t => t.tabIndex)).toEqual([0, -1, -1, -1, -1]);
    expect(doc.activeElement).toBe(getTicks()[0]);

    // End 移动到 #5
    await act(async () => {
      getTicks()[0]!.dispatchEvent({
        type: 'keydown',
        key: 'End',
        preventDefault: () => {},
        target: getTicks()[0]
      });
    });
    expect(getTicks().map(t => t.tabIndex)).toEqual([-1, -1, -1, -1, 0]);
    expect(doc.activeElement).toBe(getTicks()[4]);
  });

  it('keeps auto-scroll paused after near-bottom jump (<= 32px) even when streaming content grows', async () => {
    const wrapper = doc.createElement('div');
    wrapper.clientWidth = 1024;
    wrapper.clientHeight = 400;
    wrapper.rect = { top: 0, bottom: 400, left: 0, right: 1024, width: 1024, height: 400 };
    doc.body.appendChild(wrapper);

    const turns = [makeTurn('t-1', '第一轮'), makeTurn('t-2', '第二轮'), makeTurn('t-3', '第三轮')];
    let latestFollowing = true;
    let containerEl: MiniElement | null = null;
    let contentEl: MiniElement | null = null;

    function Harness() {
      const wrapperRef = useRef<HTMLDivElement>(wrapper as unknown as HTMLDivElement);
      const scroll = useTimelineAutoScroll('s-jump', 1, 0);
      latestFollowing = scroll.isFollowing;

      return createElement(
        'div',
        null,
        createElement(
          'div',
          {
            ref: (el: unknown) => {
              const mini = el as MiniElement | null;
              containerEl = mini;
              (scroll.containerRef as { current: unknown }).current = mini;
              if (mini) {
                mini.clientWidth = 1024;
                mini.clientHeight = 400;
                mini.scrollHeight = 3000;
                mini.rect = { top: 0, bottom: 400, left: 0, right: 1024, width: 1024, height: 400 };
                mini.onScrollTo = () => {
                  mini.dispatchEvent({ type: 'scroll', target: mini });
                };
              }
            },
            onScroll: scroll.onScroll
          },
          createElement(
            'div',
            {
              ref: (el: unknown) => {
                const mini = el as MiniElement | null;
                contentEl = mini;
                (scroll.contentRef as { current: unknown }).current = mini;
              }
            },
            createElement('div', {
              'data-timeline-turn': 't-2',
              ref: (el: unknown) => {
                const mini = el as MiniElement | null;
                if (mini) {
                  // useTimelineAutoScroll 首帧会把 scrollTop 设成 scrollHeight(3000)；
                  // 设 targetRect.top = -402 使 rawTop = 3000 + (-402) - 18 = 2580 -> 距底部 gap = 3000 - 400 - 2580 = 20px (<= 32px)
                  mini.rect = { top: -402, bottom: -220, left: 0, right: 800, width: 800, height: 182 };
                }
              }
            })
          )
        ),
        createElement(TurnNavRail, {
          sessionId: 's-jump',
          turns,
          containerRef: scroll.containerRef,
          wrapperRef,
          sessionBusy: true,
          isFollowing: scroll.isFollowing,
          onPauseFollowing: scroll.pauseFollowing
        })
      );
    }

    root = createRoot(wrapper as unknown as HTMLElement);
    await act(async () => {
      root!.render(createElement(Harness));
    });

    expect(latestFollowing).toBe(true);
    const tick2 = wrapper.querySelector('[data-testid="turn-nav-tick-2"]');
    expect(tick2).not.toBeNull();

    // 点击 #2 触发近底跳转（gap = 20px <= 32px）
    await act(async () => {
      tick2!.dispatchEvent({ type: 'click', target: tick2 });
      await new Promise(resolve => globalThis.setTimeout(resolve, 30));
    });

    const jumpedScrollTop = containerEl!.scrollTop;
    expect(3000 - 400 - jumpedScrollTop).toBe(20);
    expect(latestFollowing).toBe(false);

    // 模拟流式回复增高（ResizeObserver 触发 layoutDriven）-> 仍保持暂停，不被拽回底部
    containerEl!.scrollHeight = 3300;
    await act(async () => {
      for (const ro of resizeObservers) {
        if (ro.target === contentEl) ro.cb();
      }
      await new Promise(resolve => globalThis.setTimeout(resolve, 30));
    });

    expect(containerEl!.scrollTop).toBe(jumpedScrollTop);
    expect(latestFollowing).toBe(false);
  });

  it('uses AgentDock theme CSS-variable tokens for neutral ticks, restrained endpoints, and accent active/hover states', () => {
    const idle = resolveTickVisual({
      isActive: false,
      isOngoing: false,
      isEndpoint: false,
      itemIndex: 5,
      hoveredItemIndex: null
    });
    expect(idle).toEqual({ widthPx: 8, heightClass: 'h-[2px]', colorClass: 'bg-zinc-300' });

    const endpoint = resolveTickVisual({
      isActive: false,
      isOngoing: false,
      isEndpoint: true,
      itemIndex: 0,
      hoveredItemIndex: null
    });
    expect(endpoint).toEqual({ widthPx: 11, heightClass: 'h-[2px]', colorClass: 'bg-zinc-500/80' });

    const active = resolveTickVisual({
      isActive: true,
      isOngoing: false,
      isEndpoint: false,
      itemIndex: 5,
      hoveredItemIndex: null
    });
    expect(active).toEqual({ widthPx: 15, heightClass: 'h-[2.5px]', colorClass: 'bg-accent' });

    const hovered = resolveTickVisual({
      isActive: false,
      isOngoing: false,
      isEndpoint: false,
      itemIndex: 5,
      hoveredItemIndex: 5
    });
    expect(hovered).toEqual({ widthPx: 18, heightClass: 'h-[2.5px]', colorClass: 'bg-accent' });

    const shoulder1 = resolveTickVisual({
      isActive: false,
      isOngoing: false,
      isEndpoint: false,
      itemIndex: 6,
      hoveredItemIndex: 5
    });
    expect(shoulder1.colorClass).toBe('bg-accent/55');

    const ongoing = resolveTickVisual({
      isActive: false,
      isOngoing: true,
      isEndpoint: true,
      itemIndex: 10,
      hoveredItemIndex: null
    });
    expect(ongoing.colorClass).toContain('bg-accent/');
    expect(ongoing.colorClass).not.toContain('emerald');
  });
});
