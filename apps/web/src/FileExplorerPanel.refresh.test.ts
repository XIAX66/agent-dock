import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FsListResult, FsReadResult, FsStatResult } from './api';
import { clearSessionFileMutationListenersForTest, notifySessionFileMutation } from './file-preview-refresh';

// ---- Minimal DOM harness (aligned with TurnNavRail.test.tsx) so React 19 + real TanStack Query effects run in Node ----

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
    if (!event.target) event.target = this;
    let cur: MiniEventTarget | null = this;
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
        cur = cur.parentNode ?? (cur === cur.ownerDocument.documentElement ? cur.ownerDocument : null);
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

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }

  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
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
  constructor(text: string, ownerDocument: MiniDocument) {
    super(3, ownerDocument);
    this.data = text;
  }
  get nodeValue(): string { return this.data; }
  set nodeValue(value: string) { this.data = value; }
  override get textContent(): string { return this.data; }
  override set textContent(value: string) { this.data = value; }
}

class MiniComment extends MiniNode {
  data: string;
  constructor(text: string, ownerDocument: MiniDocument) {
    super(8, ownerDocument);
    this.data = text;
  }
  override get textContent(): string { return ''; }
}

const scrollIntoViewSpy = vi.fn();

class MiniElement extends MiniNode {
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  disabled = false;

  constructor(tagName: string, ownerDocument: MiniDocument) {
    super(1, ownerDocument);
    this.tagName = tagName.toUpperCase();
  }

  get nodeName(): string { return this.tagName; }
  get className(): string { return this.attributes.get('class') ?? ''; }
  set className(value: string) { this.attributes.set('class', value); }
  get src(): string { return this.attributes.get('src') ?? ''; }
  set src(value: string) { this.attributes.set('src', value); }
  get href(): string { return this.attributes.get('href') ?? ''; }
  set href(value: string) { this.attributes.set('href', value); }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  scrollIntoView(options?: unknown): void {
    scrollIntoViewSpy(this.getAttribute('data-line'), options);
  }

  matchesSelector(selector: string): boolean {
    const attrMatch = selector.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
    if (attrMatch) {
      const val = this.getAttribute(attrMatch[1]!);
      return attrMatch[2] === undefined ? val !== null : val === attrMatch[2];
    }
    return this.tagName.toLowerCase() === selector.toLowerCase();
  }

  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = [];
    const visit = (node: MiniNode) => {
      for (const child of node.childNodes) {
        if (child instanceof MiniElement) {
          if (child.matchesSelector(selector)) out.push(child);
          visit(child);
        }
      }
    };
    visit(this);
    return out;
  }

  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  click(): void {
    if (this.disabled) return;
    this.dispatchEvent({
      type: 'click',
      bubbles: true,
      cancelable: true,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { /* noop */ }
    });
  }
}

class MiniDocument extends MiniEventTarget {
  nodeType = 9;
  visibilityState: DocumentVisibilityState = 'visible';
  activeElement: MiniElement | null = null;
  documentElement: MiniElement;
  body: MiniElement;
  defaultView: unknown = null;

  constructor() {
    super();
    this.documentElement = new MiniElement('html', this);
    this.body = new MiniElement('body', this);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string): MiniElement { return new MiniElement(tag, this); }
  createElementNS(_ns: string, tag: string): MiniElement { return new MiniElement(tag, this); }
  createTextNode(text: string): MiniText { return new MiniText(text, this); }
  createComment(text: string): MiniComment { return new MiniComment(text, this); }
}

const fsReadTextMock = vi.fn<(id: string, path: string, options?: { format?: 'text'; hidden?: boolean }) => Promise<FsReadResult>>();
const fsListMock = vi.fn<(id: string, path?: string) => Promise<FsListResult>>();
const fsStatMock = vi.fn<(id: string, path: string) => Promise<FsStatResult>>();
const clearFsEtagCacheMock = vi.fn();

vi.mock('./api', async importOriginal => {
  const actual = await importOriginal<typeof import('./api')>();
  return {
    ...actual,
    clearFsEtagCache: (...args: Parameters<typeof actual.clearFsEtagCache>) => clearFsEtagCacheMock(...args),
    api: {
      ...actual.api,
      fsReadText: (...args: [string, string, { format?: 'text'; hidden?: boolean }?]) => fsReadTextMock(...args),
      fsList: (...args: [string, string?]) => fsListMock(...args),
      fsStat: (...args: [string, string]) => fsStatMock(...args)
    }
  };
});

vi.mock('./theme', () => ({ useResolvedTheme: () => 'light' }));
vi.mock('./system-openers', () => ({
  SYSTEM_OPENERS_QUERY_KEY: ['system-openers'],
  usePreferredOpenerId: () => undefined,
  useSystemOpeners: () => ({ data: undefined })
}));
vi.mock('./paper-reading/paper-access', () => ({ usePaperReadingAllowed: () => true }));
vi.mock('./HoverTooltip', () => ({
  HoverTooltip: ({ children }: { children: unknown }) => children
}));
vi.mock('./context-menu', () => ({
  buildFilePathMenuEntries: () => [],
  registerImageLightboxTrigger: () => undefined,
  useContextMenu: () => ({ openMenu: vi.fn(), shouldBypassEvent: () => false })
}));

import { FileExplorerPanel } from './FileExplorerPanel';

let miniDoc: MiniDocument;
let miniWin: MiniEventTarget & {
  document: MiniDocument;
  innerWidth: number;
  HTMLIFrameElement: new () => object;
  setInterval: (cb: () => void, ms?: number) => ReturnType<typeof setInterval>;
  clearInterval: (id: ReturnType<typeof setInterval>) => void;
  setTimeout: (cb: () => void, ms?: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (id: ReturnType<typeof setTimeout>) => void;
};
let container: MiniElement;
let root: Root | null = null;
let queryClient: QueryClient;

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await Promise.resolve();
      if (vi.isFakeTimers()) {
        await vi.advanceTimersByTimeAsync(0);
      } else {
        await new Promise(resolve => globalThis.setTimeout(resolve, 0));
      }
    });
  }
}

function renderPanel(props: Parameters<typeof FileExplorerPanel>[0]) {
  act(() => {
    root!.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(FileExplorerPanel, props)
      )
    );
  });
}

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  miniDoc = new MiniDocument();
  miniWin = Object.assign(new MiniEventTarget(), {
    document: miniDoc,
    innerWidth: 1280,
    HTMLIFrameElement: class HTMLIFrameElement {},
    setInterval: (cb: () => void, ms?: number) => globalThis.setInterval(cb, ms),
    clearInterval: (id: ReturnType<typeof setInterval>) => globalThis.clearInterval(id),
    setTimeout: (cb: () => void, ms?: number) => globalThis.setTimeout(cb, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id)
  });
  miniDoc.defaultView = miniWin;

  vi.stubGlobal('document', miniDoc);
  vi.stubGlobal('window', miniWin);
  vi.stubGlobal('HTMLIFrameElement', miniWin.HTMLIFrameElement);
  vi.stubGlobal('HTMLElement', MiniElement);
  vi.stubGlobal('Element', MiniElement);
  vi.stubGlobal('Node', MiniNode);

  container = miniDoc.createElement('div');
  miniDoc.body.appendChild(container);
  root = createRoot(container as unknown as globalThis.Element);
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } }
  });

  scrollIntoViewSpy.mockReset();
  fsReadTextMock.mockReset();
  fsListMock.mockReset();
  fsStatMock.mockReset();
  clearFsEtagCacheMock.mockReset();
});

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  queryClient.clear();
  clearSessionFileMutationListenersForTest();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('FileExplorerPanel refresh, cache-busting, auto-reload, and dirty protection (#174)', () => {
  it('refetches on repeated chat file link click (previewNonce), updates content smoothly, and preserves line highlight & jump', async () => {
    let version = 1;
    fsReadTextMock.mockImplementation(async () => ({
      kind: 'file',
      cwd: '/repo',
      path: 'src/demo.ts',
      size: 40 + version,
      mtime: `2026-12-24T08:00:0${version}.000Z`,
      content: `const line1 = 'v${version}';\nconst targetLine = 'hello-v${version}';\n`
    }));
    fsStatMock.mockImplementation(async () => ({
      kind: 'file',
      path: 'src/demo.ts',
      size: 40 + version,
      mtime: `2026-12-24T08:00:0${version}.000Z`,
      mtimeMs: 1_000 * version,
      version: `v${version}`
    }));

    renderPanel({
      sessionId: 'ses_1',
      cwd: '/repo',
      initialPath: 'src/demo.ts',
      targetLine: 2,
      previewNonce: 1,
      pollIntervalMs: 0
    });
    await flushMicrotasks();

    expect(fsReadTextMock).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('hello-v1');
    expect(container.textContent).toContain('L2');
    expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);
    expect(scrollIntoViewSpy).toHaveBeenLastCalledWith('2', { block: 'center', behavior: 'smooth' });

    // File changes on disk, user clicks the SAME chat file link again (previewNonce: 1 -> 2)
    version = 2;
    renderPanel({
      sessionId: 'ses_1',
      cwd: '/repo',
      initialPath: 'src/demo.ts',
      targetLine: 2,
      previewNonce: 2,
      pollIntervalMs: 0
    });
    await flushMicrotasks();

    expect(fsReadTextMock).toHaveBeenCalledTimes(2);
    expect(clearFsEtagCacheMock).toHaveBeenCalledWith('ses_1', 'src/demo.ts');
    expect(container.textContent).toContain('hello-v2');
    expect(container.textContent).toContain('L2');
    // Explicit repeated link click scrolls to targetLine again
    expect(scrollIntoViewSpy).toHaveBeenCalledTimes(2);
  });

  it('refetches when clicking the already-selected file in the file tree', async () => {
    let version = 1;
    fsListMock.mockResolvedValue({
      cwd: '/repo',
      path: '',
      entries: [{ name: 'notes.txt', type: 'file', size: 10, mtime: '2026-12-24T08:00:00.000Z' }]
    });
    fsReadTextMock.mockImplementation(async () => ({
      kind: 'file',
      cwd: '/repo',
      path: 'notes.txt',
      size: 10,
      mtime: `2026-12-24T08:00:0${version}.000Z`,
      content: `note-body-v${version}`
    }));
    fsStatMock.mockImplementation(async () => ({
      kind: 'file',
      path: 'notes.txt',
      size: 10,
      mtime: `2026-12-24T08:00:0${version}.000Z`,
      mtimeMs: 1_000 * version,
      version: `v${version}`
    }));

    // Mount without initialPath so file tree is open
    renderPanel({ sessionId: 'ses_1', cwd: '/repo', pollIntervalMs: 0 });
    await flushMicrotasks();

    const findTreeFileButton = () => {
      const treePane = container.querySelector('[data-testid="file-tree-pane"]');
      return treePane?.querySelectorAll('button').find(btn => btn.textContent.includes('notes.txt'));
    };

    const row1 = findTreeFileButton();
    expect(row1).toBeTruthy();
    act(() => { row1!.click(); });
    await flushMicrotasks();
    expect(fsReadTextMock).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('note-body-v1');

    // Modify file on disk, click the SAME selected file row in the tree again
    version = 2;
    const row2 = findTreeFileButton();
    act(() => { row2!.click(); });
    await flushMicrotasks();

    expect(fsReadTextMock).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('note-body-v2');
  });

  it('busts browser cache with &v= version param for images/SVG/PDF on re-click and manual refresh', async () => {
    fsStatMock.mockResolvedValue({
      kind: 'file',
      path: 'assets/chart.svg',
      size: 100,
      mtime: '2026-12-24T08:00:00.000Z',
      mtimeMs: 1_000,
      version: 'svg-v1'
    });

    renderPanel({
      sessionId: 'ses_1',
      cwd: '/repo',
      initialPath: 'assets/chart.svg',
      previewNonce: 1,
      pollIntervalMs: 0
    });
    await flushMicrotasks();

    const img1 = container.querySelector('img');
    expect(img1?.src).toBe('/api/sessions/ses_1/fs/read?path=assets%2Fchart.svg');

    // Re-click the same image link -> appends &v=1
    renderPanel({
      sessionId: 'ses_1',
      cwd: '/repo',
      initialPath: 'assets/chart.svg',
      previewNonce: 2,
      pollIntervalMs: 0
    });
    await flushMicrotasks();
    expect(container.querySelector('img')?.src).toBe('/api/sessions/ses_1/fs/read?path=assets%2Fchart.svg&v=1');

    // Click manual refresh button -> increments &v=2
    const refreshBtn = container.querySelector('[aria-label="刷新文件"]');
    expect(refreshBtn).toBeTruthy();
    act(() => { refreshBtn!.click(); });
    await flushMicrotasks();
    expect(container.querySelector('img')?.src).toBe('/api/sessions/ses_1/fs/read?path=assets%2Fchart.svg&v=2');

    // PDF also gets cache-busting &v= on re-click
    renderPanel({
      sessionId: 'ses_1',
      cwd: '/repo',
      initialPath: 'docs/spec.pdf',
      previewNonce: 3,
      pollIntervalMs: 0
    });
    await flushMicrotasks();
    const iframeSrc1 = container.querySelector('iframe')?.src;
    expect(iframeSrc1).toContain('/api/sessions/ses_1/fs/read?path=docs%2Fspec.pdf&v=');

    renderPanel({
      sessionId: 'ses_1',
      cwd: '/repo',
      initialPath: 'docs/spec.pdf',
      previewNonce: 4,
      pollIntervalMs: 0
    });
    await flushMicrotasks();
    const iframeSrc2 = container.querySelector('iframe')?.src;
    expect(iframeSrc2).not.toBe(iframeSrc1);
    expect(iframeSrc2).toContain('/api/sessions/ses_1/fs/read?path=docs%2Fspec.pdf&v=');
  });

  it('auto-refreshes smoothly on tool_result mutation and external fs/stat updates without yanking scroll position', async () => {
    vi.useFakeTimers();
    let version = 1;
    fsReadTextMock.mockImplementation(async () => ({
      kind: 'file',
      cwd: '/repo',
      path: 'src/live.ts',
      size: 20 + version,
      mtime: `2026-12-24T08:00:0${version}.000Z`,
      content: `line1-v${version}\nline2-v${version}\n`
    }));
    fsStatMock.mockImplementation(async () => ({
      kind: 'file',
      path: 'src/live.ts',
      size: 20 + version,
      mtime: `2026-12-24T08:00:0${version}.000Z`,
      mtimeMs: 1_000 * version,
      version: `stat-v${version}`
    }));

    renderPanel({
      sessionId: 'ses_1',
      cwd: '/repo',
      initialPath: 'src/live.ts',
      targetLine: 2,
      previewNonce: 1,
      pollIntervalMs: 1_000
    });
    await flushMicrotasks();
    expect(container.textContent).toContain('line2-v1');
    expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);

    // 1. Unrelated tool_result must NOT trigger refetch
    act(() => {
      notifySessionFileMutation({
        sessionId: 'ses_1',
        paths: ['/repo/src/unrelated.ts'],
        wildcard: false,
        toolName: 'Edit',
        timestamp: Date.now()
      });
    });
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    await flushMicrotasks();
    expect(fsReadTextMock).toHaveBeenCalledTimes(1);

    // 2. Matching tool_result triggers smooth auto-refresh WITHOUT yanking scrollIntoView
    version = 2;
    act(() => {
      notifySessionFileMutation({
        sessionId: 'ses_1',
        paths: ['/repo/src/live.ts'],
        wildcard: false,
        toolName: 'Edit',
        timestamp: Date.now()
      });
    });
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    await flushMicrotasks();
    expect(fsReadTextMock).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('line2-v2');
    // Scroll position preserved: scrollIntoView was NOT re-triggered by content-only auto-refresh
    expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);

    // 3. External edit detected via /fs/stat poll triggers smooth auto-refresh
    // First re-baseline stat at v2
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    await flushMicrotasks();
    expect(fsReadTextMock).toHaveBeenCalledTimes(2);

    version = 3;
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    await flushMicrotasks();
    expect(fsReadTextMock).toHaveBeenCalledTimes(3);
    expect(container.textContent).toContain('line2-v3');
    expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);
  });

  it('protects unsaved edits (dirty state) from silent overwrite and reloads only when user explicitly confirms', async () => {
    vi.useFakeTimers();
    let version = 1;
    fsReadTextMock.mockImplementation(async () => ({
      kind: 'file',
      cwd: '/repo',
      path: 'draft.md',
      size: 10 + version,
      mtime: `2026-12-24T08:00:0${version}.000Z`,
      content: `# Draft v${version}`
    }));
    fsStatMock.mockImplementation(async () => ({
      kind: 'file',
      path: 'draft.md',
      size: 10 + version,
      mtime: `2026-12-24T08:00:0${version}.000Z`,
      mtimeMs: 1_000 * version,
      version: `draft-v${version}`
    }));

    const onExternalChangeDetected = vi.fn();
    const onReloadFromDisk = vi.fn();

    renderPanel({
      sessionId: 'ses_1',
      cwd: '/repo',
      initialPath: 'draft.md',
      previewNonce: 1,
      hasUnsavedChanges: true,
      onExternalChangeDetected,
      onReloadFromDisk,
      pollIntervalMs: 1_000
    });
    await flushMicrotasks();
    expect(fsReadTextMock).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Draft v1');
    expect(container.querySelector('[data-testid="file-preview-dirty-banner"]')).toBeNull();

    // External modification arrives while dirty: MUST NOT silently refetch/overwrite!
    version = 2;
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    await flushMicrotasks();

    expect(fsReadTextMock).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Draft v1');
    expect(onExternalChangeDetected).toHaveBeenCalledWith({ path: 'draft.md', reason: 'external' });
    expect(container.querySelector('[data-testid="file-preview-dirty-banner"]')).not.toBeNull();

    // User clicks explicit "加载最新内容" button -> calls onReloadFromDisk and loads v2
    const reloadBtn = container.querySelector('[data-testid="file-preview-dirty-reload"]');
    expect(reloadBtn).not.toBeNull();
    act(() => { reloadBtn!.click(); });
    await flushMicrotasks();

    expect(onReloadFromDisk).toHaveBeenCalledWith('draft.md');
    expect(fsReadTextMock).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Draft v2');
    expect(container.querySelector('[data-testid="file-preview-dirty-banner"]')).toBeNull();
  });

  it('pauses background polling while inactive and flushes deferred refresh immediately when reactivated', async () => {
    vi.useFakeTimers();
    let version = 1;
    fsReadTextMock.mockImplementation(async () => ({
      kind: 'file',
      cwd: '/repo',
      path: 'README.md',
      size: 10 + version,
      mtime: `2026-12-24T08:00:0${version}.000Z`,
      content: `# Title v${version}`
    }));
    fsStatMock.mockImplementation(async () => ({
      kind: 'file',
      path: 'README.md',
      size: 10 + version,
      mtime: `2026-12-24T08:00:0${version}.000Z`,
      mtimeMs: 1_000 * version,
      version: `readme-v${version}`
    }));

    renderPanel({
      sessionId: 'ses_1',
      cwd: '/repo',
      initialPath: 'README.md',
      previewNonce: 1,
      active: false,
      pollIntervalMs: 1_000
    });
    await flushMicrotasks();
    expect(fsReadTextMock).toHaveBeenCalledTimes(1);
    expect(fsStatMock).not.toHaveBeenCalled();

    // Tool mutation arrives while side pane is hidden (active=false): deferred, zero premature refetch
    version = 2;
    act(() => {
      notifySessionFileMutation({
        sessionId: 'ses_1',
        paths: ['/repo/README.md'],
        wildcard: false,
        toolName: 'Write',
        timestamp: Date.now()
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500);
    });
    await flushMicrotasks();
    expect(fsReadTextMock).toHaveBeenCalledTimes(1);
    expect(fsStatMock).not.toHaveBeenCalled();

    // Side pane becomes active again -> immediately flushes deferred refresh!
    renderPanel({
      sessionId: 'ses_1',
      cwd: '/repo',
      initialPath: 'README.md',
      previewNonce: 1,
      active: true,
      pollIntervalMs: 1_000
    });
    await flushMicrotasks();
    expect(fsReadTextMock).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Title v2');
  });
});
