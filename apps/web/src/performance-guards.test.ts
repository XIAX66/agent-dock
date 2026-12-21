import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { samePluginInteractionsMap } from './queued-task-display';

const sourceDir = dirname(fileURLToPath(import.meta.url));

describe('Frontend render stability & performance guards', () => {
  it('samePluginInteractionsMap reuses stable Map references across identical snapshots and detects diffs', () => {
    const emptyA = new Map<string, unknown>();
    const emptyB = new Map<string, unknown>();
    expect(samePluginInteractionsMap(emptyA, emptyB)).toBe(true);

    const a = new Map<string, unknown>([
      ['ask_user_question:q1', { version: 1, answers: [{ questionId: 'q1', selectedValues: ['a'] }] }]
    ]);
    const b = new Map<string, unknown>([
      ['ask_user_question:q1', { version: 1, answers: [{ questionId: 'q1', selectedValues: ['a'] }] }]
    ]);
    const c = new Map<string, unknown>([
      ['ask_user_question:q1', { version: 1, answers: [{ questionId: 'q1', selectedValues: ['b'] }] }]
    ]);
    const d = new Map<string, unknown>([
      ['ask_user_question:q1', { version: 1, answers: [{ questionId: 'q1', selectedValues: ['a'] }] }],
      ['confirm_action:c1', { version: 1, decision: 'confirm' }]
    ]);

    expect(samePluginInteractionsMap(a, a)).toBe(true);
    expect(samePluginInteractionsMap(a, b)).toBe(true);
    expect(samePluginInteractionsMap(a, c)).toBe(false);
    expect(samePluginInteractionsMap(a, d)).toBe(false);
    expect(samePluginInteractionsMap(a, emptyA)).toBe(false);
  });

  it('keeps SessionPane timeline item callbacks memo-stable and avoids full useCompanion / useDockStore subscriptions', () => {
    const sessionPaneSrc = readFileSync(join(sourceDir, 'SessionPane.tsx'), 'utf8');

    // Callbacks passed to every TimelineItem / ActivityPanel / MarkdownContent MUST use useMemoizedFn
    expect(sessionPaneSrc).toMatch(/const handleGenUiFollowUp = useMemoizedFn\(/);
    expect(sessionPaneSrc).toMatch(/const handleInteractOutputPlugin = useMemoizedFn\(/);
    expect(sessionPaneSrc).toMatch(/const handleResolveHerderPermission = useMemoizedFn\(/);
    expect(sessionPaneSrc).toMatch(/samePluginInteractionsMap\(prevPluginInteractionsRef\.current,\s*next\)/);

    // SessionPane body must NOT subscribe to full useCompanion() or full useDockStore()
    const bodyStart = sessionPaneSrc.indexOf('export const SessionPane = memo(');
    expect(bodyStart).toBeGreaterThan(0);
    const sessionPaneBody = sessionPaneSrc.slice(bodyStart);
    expect(sessionPaneBody).not.toContain('useCompanion()');
    expect(sessionPaneBody).not.toContain('useDockStore()');
    expect(sessionPaneBody).toContain('useCompanionName(');
  });

  it('decouples App session list memo pipeline from assistantState.tasks polling and uses O(1) lookups', () => {
    const appSrc = readFileSync(join(sourceDir, 'App.tsx'), 'utf8');

    expect(appSrc).toMatch(
      /const mergedSessions = useMemo\(\s*\(\) => mergeAggregatedSessions\(sessions\.data \?\? \[\], nodesSessions\.data\),\s*\[sessions\.data, nodesSessions\.data\]\s*\);/
    );
    expect(appSrc).toContain('const sortedSessionsById = useMemo(');
    expect(appSrc).toContain('const handleOpenSidebar = useMemoizedFn(');
    expect(appSrc).toContain('const handleTogglePane = useMemoizedFn(');
    // SessionPane instances in App.tsx must receive stable callbacks instead of inline arrows
    expect(appSrc).not.toMatch(/<SessionPane[^>]*onOpenSidebar=\{\(\) =>/);
    expect(appSrc).not.toMatch(/<SessionPane[^>]*onTogglePane=\{\(\) =>/);
  });

  it('keeps InlineAnnotationLayer memoized with throttled streaming layout measurement', () => {
    const layerSrc = readFileSync(join(sourceDir, 'InlineAnnotationLayer.tsx'), 'utf8');
    expect(layerSrc).toContain('export const InlineAnnotationLayer = memo(function InlineAnnotationLayer');
    expect(layerSrc).toContain('STREAM_MEASURE_THROTTLE_MS');
    expect(layerSrc).toContain('hadHighlightsRef');
  });

  it('shares a single window probe listener across all ErrorBoundary instances and skips desktop steady-state blur recovery', () => {
    const ebSrc = readFileSync(join(sourceDir, 'error-boundary', 'ErrorBoundary.tsx'), 'utf8');
    expect(ebSrc).toContain('const probeListeners = new Set<ProbeListener>()');
    expect(ebSrc).toContain('registerProbeListener(this.handleProbeEvent)');
    expect(ebSrc).toContain('unregisterProbeListener(this.handleProbeEvent)');

    const vvSrc = readFileSync(join(sourceDir, 'useVisualViewportShell.ts'), 'utf8');
    expect(vvSrc).toContain('function isFinePointerDesktop()');
    expect(vvSrc).toContain('isDesktopSteadyState()');
  });
});
