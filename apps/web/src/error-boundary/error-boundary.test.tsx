import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AppErrorBoundary,
  buildDiagnosticReport,
  CHUNK_RELOAD_COOLDOWN_MS,
  CHUNK_RELOAD_GUARD_KEY,
  clearChunkReloadGuard,
  ErrorBoundary,
  ErrorFallbackView,
  InlineErrorBoundary,
  installChunkRecoveryListeners,
  isChunkLoadError,
  readChunkReloadGuard,
  redactSensitiveText,
  redactUrl,
  SectionErrorBoundary,
  tryRecoverFromChunkError,
  type StorageLike
} from './index';

const CJK_RE = /[\u4e00-\u9fff]/;
const currentDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = dirname(currentDir);
const webRootDir = dirname(webSrcDir);

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: key => (map.has(key) ? map.get(key)! : null),
    setItem: (key, value) => { map.set(key, value); },
    removeItem: key => { map.delete(key); }
  };
}

function createFakeWindowTarget() {
  const listeners = new Map<string, Set<EventListener>>();
  return {
    addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      const fn = typeof listener === 'function' ? listener : listener.handleEvent.bind(listener);
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      const fn = typeof listener === 'function' ? listener : listener.handleEvent.bind(listener);
      listeners.get(type)?.delete(fn);
    },
    dispatch(type: string, event: Event) {
      for (const fn of listeners.get(type) ?? []) {
        fn(event);
      }
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0;
    }
  };
}

afterEach(() => {
  clearChunkReloadGuard(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Error diagnostics sanitization & classification', () => {
  it('strictly scrubs ?t= tokens, auth params, Bearer headers, JWTs, and API keys from URLs and reports', () => {
    const dirtyUrl = 'http://127.0.0.1:4310/sessions/ses_123?t=eyJ2IjoxLCJrIjoibWFzdGVyIn0.secretSig123&right=files&api_key=sk-supersecretkey123456';
    const cleanedUrl = redactUrl(dirtyUrl);
    expect(cleanedUrl).toContain('/sessions/ses_123');
    expect(cleanedUrl).toContain('right=files');
    expect(cleanedUrl).toContain('t=[REDACTED]');
    expect(cleanedUrl).toContain('api_key=[REDACTED]');
    expect(cleanedUrl).not.toContain('secretSig123');
    expect(cleanedUrl).not.toContain('sk-supersecretkey123456');

    const dirtyErr = new Error(
      'Failed to load https://dock.example.com/main?t=eyJhbGciOiJIUzI1NiJ9.payload_12345.sig_67890 with Bearer my_secret_bearer_token and key ghp_abcdef1234567890'
    );
    const report = buildDiagnosticReport({
      error: dirtyErr,
      scope: 'root',
      category: 'render-error',
      route: '/main?t=eyJ2IjoxfQ.abc123456789&pane=ses_9',
      version: '0.4.38',
      componentStack: '\n    at SessionPane\n    at App',
      viewport: '1280x800',
      theme: 'dark',
      locale: 'zh-CN'
    });

    expect(report).toContain('Version: 0.4.38');
    expect(report).toContain('Scope: root');
    expect(report).toContain('Route: /main?t=[REDACTED]&pane=ses_9');
    expect(report).toContain('Component Stack:');
    expect(report).toContain('at SessionPane');
    expect(report).not.toContain('abc123456789');
    expect(report).not.toContain('payload_12345');
    expect(report).not.toContain('my_secret_bearer_token');
    expect(report).not.toContain('ghp_abcdef1234567890');
    expect(redactSensitiveText('Bearer tok_abcdef123456')).toBe('Bearer [REDACTED]');
  });

  it('accurately identifies stale chunk / Vite preload errors without false positives', () => {
    expect(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: http://127.0.0.1:4310/assets/ImageLightbox-BDMgsMe-.js'))).toBe(true);
    expect(isChunkLoadError(new Error('Importing a module script failed.'))).toBe(true);
    expect(isChunkLoadError(new Error('Unable to preload CSS for /assets/PhoneShell-Da9qK0rI.css'))).toBe(true);
    const chunkErr = new Error('Loading chunk 42 failed');
    chunkErr.name = 'ChunkLoadError';
    expect(isChunkLoadError(chunkErr)).toBe(true);

    expect(isChunkLoadError(new TypeError("Cannot read properties of undefined (reading 'id')"))).toBe(false);
    expect(isChunkLoadError(new RangeError('Maximum call stack size exceeded'))).toBe(false);
  });
});

describe('Stale chunk recovery & anti-infinite-reload guard', () => {
  it('reloads once on first stale chunk error and falls back cleanly on second failure within cooldown', () => {
    const storage = createMemoryStorage();
    const reload = vi.fn();
    const onExhausted = vi.fn();
    const t0 = 1_700_000_000_000;

    const first = tryRecoverFromChunkError({
      error: new TypeError('Failed to fetch dynamically imported module: /assets/ImageLightbox-BDMgsMe-.js?t=secret_tok_999'),
      storage,
      now: t0,
      route: '/main?t=secret_tok_999',
      reload,
      onExhausted
    });

    expect(first.action).toBe('reloaded');
    expect(reload).toHaveBeenCalledTimes(1);
    expect(onExhausted).not.toHaveBeenCalled();

    const stored = readChunkReloadGuard(storage);
    expect(stored?.at).toBe(t0);
    expect(stored?.route).toBe('/main?t=[REDACTED]');
    expect(stored?.reason).not.toContain('secret_tok_999');

    // Second failure 5 seconds later must NOT reload again
    const second = tryRecoverFromChunkError({
      error: new TypeError('Failed to fetch dynamically imported module: /assets/ImageLightbox-BDMgsMe-.js'),
      storage,
      now: t0 + 5_000,
      reload,
      onExhausted
    });

    expect(second.action).toBe('fallback');
    expect(reload).toHaveBeenCalledTimes(1);
    expect(onExhausted).toHaveBeenCalledTimes(1);

    // After cooldown expires, a fresh reload is permitted again
    const third = tryRecoverFromChunkError({
      error: new TypeError('Failed to fetch dynamically imported module: /assets/PhoneShell-old.js'),
      storage,
      now: t0 + CHUNK_RELOAD_COOLDOWN_MS + 1_000,
      reload,
      onExhausted
    });
    expect(third.action).toBe('reloaded');
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('wires vite:preloadError, chunk unhandledrejection, and asset load errors with single-reload guard', () => {
    const target = createFakeWindowTarget();
    const storage = createMemoryStorage();
    const reload = vi.fn();
    const onFallback = vi.fn();
    let clock = 2_000_000_000_000;

    const dispose = installChunkRecoveryListeners({
      target: target as unknown as Pick<Window, 'addEventListener' | 'removeEventListener'>,
      storage,
      now: () => clock,
      reload,
      onFallback
    });

    // 1. vite:preloadError triggers preventDefault + one-shot reload
    const preloadEvent = Object.assign(new Event('vite:preloadError', { cancelable: true }), {
      payload: new Error('Unable to preload CSS for /assets/ImageLightbox-old.css')
    });
    target.dispatch('vite:preloadError', preloadEvent);
    expect(preloadEvent.defaultPrevented).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(onFallback).not.toHaveBeenCalled();

    // 2. Second vite:preloadError within cooldown hits fallback instead of reloading
    clock += 3_000;
    const secondPreload = Object.assign(new Event('vite:preloadError', { cancelable: true }), {
      payload: new Error('Failed to fetch dynamically imported module: /assets/ImageLightbox-old.js')
    });
    target.dispatch('vite:preloadError', secondPreload);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(onFallback.mock.calls[0]?.[1]).toBe('vite:preloadError');

    // 3. Non-chunk unhandledrejection is ignored
    const normalRej = Object.assign(new Event('unhandledrejection', { cancelable: true }), {
      reason: new Error('API request timeout')
    });
    target.dispatch('unhandledrejection', normalRej);
    expect(normalRej.defaultPrevented).toBe(false);
    expect(onFallback).toHaveBeenCalledTimes(1);

    // 4. Chunk unhandledrejection within cooldown hits fallback
    const chunkRej = Object.assign(new Event('unhandledrejection', { cancelable: true }), {
      reason: new TypeError('Failed to fetch dynamically imported module: /assets/mermaid.js')
    });
    target.dispatch('unhandledrejection', chunkRej);
    expect(chunkRej.defaultPrevented).toBe(true);
    expect(onFallback).toHaveBeenCalledTimes(2);
    expect(onFallback.mock.calls[1]?.[1]).toBe('unhandledrejection');

    // 5. Dispose removes all listeners cleanly
    dispose();
    expect(target.listenerCount('vite:preloadError')).toBe(0);
    expect(target.listenerCount('unhandledrejection')).toBe(0);
    expect(target.listenerCount('error')).toBe(0);
  });
});

describe('ErrorBoundary & ErrorFallbackView rendering, reset, isolation & bilingual safety', () => {
  it('renders root, section, and inline fallbacks cleanly in zh-CN and en-US with zero CJK leakage in en-US', () => {
    const err = new Error('Boom at /sessions/ses_1?t=secret_abc_999');

    for (const variant of ['root', 'section', 'inline'] as const) {
      const enHtml = renderToStaticMarkup(
        createElement(ErrorFallbackView, {
          error: err,
          variant,
          scope: variant,
          category: 'render-error',
          locale: 'en-US',
          onRetry: () => undefined,
          onClose: variant !== 'root' ? () => undefined : undefined,
          rawFallbackText: variant === 'inline' ? 'Original raw message text' : undefined
        })
      );
      expect(enHtml).toContain(`data-testid="error-boundary-${variant}"`);
      expect(enHtml).toContain('data-testid="error-boundary-retry"');
      expect(enHtml).toContain('data-testid="error-boundary-copy"');
      expect(enHtml).toContain('data-testid="error-boundary-details-toggle"');
      expect(enHtml).not.toContain('secret_abc_999');
      expect(CJK_RE.test(enHtml), `en-US ${variant} fallback leaked CJK: ${enHtml}`).toBe(false);

      const zhHtml = renderToStaticMarkup(
        createElement(ErrorFallbackView, {
          error: err,
          variant,
          scope: variant,
          category: 'chunk-mismatch',
          locale: 'zh-CN',
          onRetry: () => undefined
        })
      );
      expect(zhHtml).toContain('data-testid="error-boundary-reload"');
      expect(zhHtml).toContain('刷新页面');
      expect(zhHtml).not.toContain('secret_abc_999');
    }

    const rootHtml = renderToStaticMarkup(
      createElement(ErrorFallbackView, {
        error: err,
        variant: 'root',
        scope: 'root',
        category: 'render-error',
        locale: 'zh-CN',
        onRetry: () => undefined
      })
    );
    expect(rootHtml).toContain('data-testid="error-boundary-home"');
    expect(rootHtml).toContain('回到首页');
  });

  it('catches errors via ErrorBoundary lifecycle, resets on retry and resetKey changes, and isolates sibling UI', () => {
    const onReset = vi.fn();
    const boundary = new ErrorBoundary({
      variant: 'section',
      scope: 'session-pane',
      resetKey: 'ses_a',
      onReset,
      children: createElement('div', { 'data-testid': 'healthy-child' }, 'Session OK')
    });

    // Simulate state setter for direct lifecycle verification in Node vitest
    const applyState = (updater: unknown) => {
      const patch = typeof updater === 'function'
        ? (updater as (prev: typeof boundary.state) => Partial<typeof boundary.state>)(boundary.state)
        : (updater as Partial<typeof boundary.state>);
      boundary.state = { ...boundary.state, ...patch };
    };
    boundary.setState = applyState as typeof boundary.setState;

    // 1. Healthy render
    expect(renderToStaticMarkup(boundary.render() as ReturnType<typeof createElement>)).toContain('Session OK');

    // 2. Caught error switches to isolated fallback without crashing outer shell
    const derived = ErrorBoundary.getDerivedStateFromError(new Error('Render crash in session A'));
    boundary.state = { ...boundary.state, ...derived };
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    boundary.componentDidCatch(new Error('Render crash in session A'), { componentStack: '\n    at SessionPane' });
    consoleSpy.mockRestore();

    const crashedTree = createElement(
      'div',
      { 'data-testid': 'host-shell' },
      createElement('aside', { 'data-testid': 'sidebar-alive' }, 'Sidebar Alive'),
      boundary.render() as ReturnType<typeof createElement>
    );
    const crashedHtml = renderToStaticMarkup(crashedTree);
    expect(crashedHtml).toContain('Sidebar Alive');
    expect(crashedHtml).toContain('data-testid="error-boundary-section"');
    expect(crashedHtml).toContain('data-error-scope="session-pane"');

    // 3. Switching resetKey (e.g. selecting session B) auto-clears the error boundary
    const prevProps = { ...boundary.props };
    (boundary as { props: typeof boundary.props }).props = { ...boundary.props, resetKey: 'ses_b' };
    boundary.componentDidUpdate(prevProps);
    expect(boundary.state.error).toBeNull();
    expect(renderToStaticMarkup(boundary.render() as ReturnType<typeof createElement>)).toContain('Session OK');

    // 4. Explicit Retry resets error state and notifies onReset
    boundary.state = { ...boundary.state, ...ErrorBoundary.getDerivedStateFromError(new Error('Second crash')) };
    expect(boundary.state.error).not.toBeNull();
    (boundary as unknown as { handleRetry(): void }).handleRetry();
    expect(boundary.state.error).toBeNull();
    expect(onReset).toHaveBeenCalledTimes(1);

    // 5. Convenience wrappers render cleanly in healthy state
    const healthyApp = renderToStaticMarkup(
      <AppErrorBoundary>
        <SectionErrorBoundary scope="workstreams">
          <InlineErrorBoundary scope="timeline-item">
            <span>OK</span>
          </InlineErrorBoundary>
        </SectionErrorBoundary>
      </AppErrorBoundary>
    );
    expect(healthyApp).toBe('<span>OK</span>');
  });
});

describe('Full-site anti-whitescreen wiring & Rules-of-Hooks regression guard', () => {
  it('wires bootstrap fallback in index.html, root boundary + chunk recovery in main.tsx, and subtree boundaries across key views', () => {
    const indexHtml = readFileSync(join(webRootDir, 'index.html'), 'utf8');
    expect(indexHtml).toContain('__agentdockBoot');
    expect(indexHtml).toContain('vite:preloadError');
    expect(indexHtml).toContain(CHUNK_RELOAD_GUARD_KEY);
    expect(indexHtml).toContain('bootstrap-error-fallback');

    const mainTsx = readFileSync(join(webSrcDir, 'main.tsx'), 'utf8');
    expect(mainTsx).toContain('installChunkRecoveryListeners');
    expect(mainTsx).toContain('<AppErrorBoundary>');
    expect(mainTsx).toContain('markAppMounted');
    expect(mainTsx).toContain('renderBootstrapFallback');

    const appTsx = readFileSync(join(webSrcDir, 'App.tsx'), 'utf8');
    expect(appTsx).toContain('scope="session-pane"');
    expect(appTsx).toContain("boardView === 'workstreams' ? 'workstreams' : 'board'");
    expect(appTsx).toContain('scope="phone-shell"');

    const phoneTsx = readFileSync(join(webSrcDir, 'mobile', 'PhoneShell.tsx'), 'utf8');
    expect(phoneTsx).toContain('scope={`phone-tab:${activeTab}`}');
    expect(phoneTsx).toContain('scope={`phone-push:${topPush.kind}`}');

    const sessionTsx = readFileSync(join(webSrcDir, 'SessionPane.tsx'), 'utf8');
    expect(sessionTsx).toContain('scope="timeline-item"');
    expect(sessionTsx).toContain('scope="activity-panel"');
    expect(sessionTsx).toContain('scope="decision-inbox"');

    const settingsTsx = readFileSync(join(webSrcDir, 'settings', 'SettingsCenterDialog.tsx'), 'utf8');
    expect(settingsTsx).toContain('scope={`settings:${category}`}');

    const mdTsx = readFileSync(join(webSrcDir, 'MarkdownContent.tsx'), 'utf8');
    expect(mdTsx).toContain('scope="image-lightbox"');

    const dialogHostTsx = readFileSync(join(webSrcDir, 'DialogHost.tsx'), 'utf8');
    expect(dialogHostTsx).toContain('scope="settings-center"');
  });

  it('enforces zero React Hooks called after a conditional early return across all web TSX components (regression for App.tsx webDenied crash)', () => {
    const collectTsx = (dir: string): string[] => {
      const results: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) results.push(...collectTsx(full));
        else if (entry.name.endsWith('.tsx') && !entry.name.includes('.test.')) results.push(full);
      }
      return results;
    };

    const HOOK_RE = /^use[A-Z0-9_]/;
    const QUICK_HOOK_SCAN = /\buse[A-Z0-9_]\w*\s*\(/;
    const violations: string[] = [];

    for (const file of collectTsx(webSrcDir)) {
      const src = readFileSync(file, 'utf8');
      if (!QUICK_HOOK_SCAN.test(src)) continue;
      const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
      const checkBlock = (block: ts.Block, fnName: string) => {
        let firstConditionalReturnLine: number | null = null;
        for (const stmt of block.statements) {
          let hookFound = null as { name: string; line: number } | null;
          const scanForHook = (node: ts.Node) => {
            if (hookFound) return;
            if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
            if (ts.isCallExpression(node)) {
              let name = '';
              if (ts.isIdentifier(node.expression)) name = node.expression.text;
              else if (ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.name)) {
                name = node.expression.name.text;
              }
              if (HOOK_RE.test(name)) {
                hookFound = { name, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 };
                return;
              }
            }
            ts.forEachChild(node, scanForHook);
          };
          scanForHook(stmt);
          if (hookFound && firstConditionalReturnLine !== null) {
            const rel = resolve(file).slice(resolve(webSrcDir).length + 1);
            violations.push(`${rel}: ${fnName} calls ${hookFound.name}() at L${hookFound.line} after conditional return at L${firstConditionalReturnLine}`);
          }
          const hasDirectReturn = (node: ts.Node): boolean => {
            if (ts.isFunctionLike(node) || ts.isClassLike(node)) return false;
            if (ts.isReturnStatement(node)) return true;
            let found = false;
            ts.forEachChild(node, child => {
              if (hasDirectReturn(child)) found = true;
            });
            return found;
          };
          if (firstConditionalReturnLine === null && (ts.isIfStatement(stmt) || ts.isSwitchStatement(stmt)) && hasDirectReturn(stmt)) {
            firstConditionalReturnLine = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
          }
        }
      };

      const visit = (node: ts.Node, parent?: ts.Node) => {
        if (ts.isFunctionDeclaration(node) && node.body) {
          checkBlock(node.body, node.name?.text ?? '<anon>');
        } else if ((ts.isFunctionExpression(node) || ts.isArrowFunction(node)) && ts.isBlock(node.body)) {
          let name = node.name?.text;
          if (!name && parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
            name = parent.name.text;
          }
          checkBlock(node.body, name ?? '<fn>');
        }
        ts.forEachChild(node, child => visit(child, node));
      };
      visit(sf);
    }

    expect(violations).toEqual([]);
  }, 20_000);
});
