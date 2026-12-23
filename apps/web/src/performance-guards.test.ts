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

  it('isolates 1s SessionPane timers, memoizes per-turn timeline rendering, and relaxes idle/archived tasks polling', () => {
    const sessionPaneSrc = readFileSync(join(sourceDir, 'SessionPane.tsx'), 'utf8');
    const bodyStart = sessionPaneSrc.indexOf('export const SessionPane = memo(');
    expect(bodyStart).toBeGreaterThan(0);
    const sessionPaneBody = sessionPaneSrc.slice(bodyStart);

    // 1-second timers MUST live in isolated leaf components, NEVER inside SessionPane root body
    expect(sessionPaneSrc).toContain('const SessionHeaderElapsed = memo(');
    expect(sessionPaneSrc).toContain('const SessionLiveUsagePopover = memo(');
    expect(sessionPaneBody).not.toContain('useElapsedNow(');

    // Timeline turns must be rendered via MemoizedTimelineTurn
    expect(sessionPaneSrc).toContain('const MemoizedTimelineTurn = memo(');
    expect(sessionPaneBody).toContain('<MemoizedTimelineTurn');

    // Tasks polling stops on archived sessions and relaxes to 15s when idle
    expect(sessionPaneBody).toContain('sessionBusy ? 2_000 : 15_000');
  });

  it('stabilizes MarkdownContent plugins/components, removes JSON.stringify from TimelineItem memo, and defers 2MB tokenizer chunk', () => {
    const mdSrc = readFileSync(join(sourceDir, 'MarkdownContent.tsx'), 'utf8');
    expect(mdSrc).toContain('const EMPTY_REHYPE_PLUGINS');
    expect(mdSrc).toContain('const markdownUrlTransform');
    expect(mdSrc).toContain('const dynamicRef = useRef(');
    expect(mdSrc).not.toMatch(/rehypePlugins=\{animateUnits \? \[rehypeTextUnits\] : \[\]\}/);

    const tlSrc = readFileSync(join(sourceDir, 'TimelineItems.tsx'), 'utf8');
    expect(tlSrc).not.toContain('JSON.stringify(prev.event.data.status');
    expect(tlSrc).toContain('sameEventStatus(prev.event.data.status, next.event.data.status)');
    expect(tlSrc).toContain('{ loadTokenizer: open }');

    const composerSrc = readFileSync(join(sourceDir, 'Composer.tsx'), 'utf8');
    expect(composerSrc).toContain("loadTokenizer: panel === 'systemPrompt'");
  });

  it('lazy-loads heavy secondary views/dialogs in App.tsx and uses conditional ETag + slim/summary views in api.ts', () => {
    const appSrc = readFileSync(join(sourceDir, 'App.tsx'), 'utf8');
    for (const name of ['SettingsCenterDialog', 'ScheduleDialog', 'TerminalPanel', 'BoardWorkspace', 'WorkstreamsView']) {
      expect(appSrc).toMatch(new RegExp(`const ${name} = lazy\\(`));
    }

    const apiSrc = readFileSync(join(sourceDir, 'api.ts'), 'utf8');
    expect(apiSrc).toContain("jsonWithEtag<Session[]>('/api/sessions?view=summary')");
    expect(apiSrc).toContain("jsonWithEtag<AssistantState>('/api/assistant/state?view=slim'");
    expect(apiSrc).toContain("jsonWithEtag<Task[]>(buildSessionApiUrl(id, '/tasks'))");
  });

  it('guards long-conversation tail paging, progressive turn windowing, memoized turn rows, O(1) task lookup, and cached TurnNav offsets', () => {
    const sessionPaneSrc = readFileSync(join(sourceDir, 'SessionPane.tsx'), 'utf8');
    expect(sessionPaneSrc).toContain('const MemoizedTimelineTurn = memo(function MemoizedTimelineTurn');
    expect(sessionPaneSrc).toContain('api.eventsTimelinePage(');
    expect(sessionPaneSrc).toContain('api.turnsIndex(');
    expect(sessionPaneSrc).toContain('aroundTurn: target.turnId');
    expect(sessionPaneSrc).toContain('detached-back-to-latest-btn');
    expect(sessionPaneSrc).toContain('sliceVisibleTurns(liveTimelineTurns, effectiveVisibleTurnCount)');
    expect(sessionPaneSrc).toContain('createJumpRequestController()');
    expect(sessionPaneSrc).toContain('notifyEventSnapshotApplied(');
    expect(sessionPaneSrc).toContain('resolvePreservedVisibleTurnCount(');
    expect(sessionPaneSrc).toContain('mergeLoadedTurnsForNav(');
    expect(sessionPaneSrc).toContain('onEnsureTurnVisible={ensureTurnVisible}');
    expect(sessionPaneSrc).toContain('onJumpToTurn={jumpToTurn}');
    expect(sessionPaneSrc).toContain('onCancelPendingJump={cancelPendingJump}');

    const timelineSrc = readFileSync(join(sourceDir, 'timeline.ts'), 'utf8');
    expect(timelineSrc).toContain('const tasksById = new Map<string, Task>()');

    const timelineItemsSrc = readFileSync(join(sourceDir, 'TimelineItems.tsx'), 'utf8');
    expect(timelineItemsSrc).toContain('sameEventStatus(prev.event.data.status, next.event.data.status)');

    const navRailSrc = readFileSync(join(sourceDir, 'TurnNavRail.tsx'), 'utf8');
    expect(navRailSrc).toContain('resolveActiveTurnIdFromOffsets(');
    expect(navRailSrc).toContain('buildCompressedTurnNavTicks(');
    expect(navRailSrc).toContain('resolveTurnIndexFromTrackPointer(');
    expect(navRailSrc).toContain('turnOffsetsRef');
    // TurnNavRail & detached back-to-latest pill strictly follow AgentDock theme CSS tokens
    expect(navRailSrc).toContain('bg-accent');
    expect(navRailSrc).toContain('bg-accent-soft');
    expect(navRailSrc).not.toContain('bg-emerald-');
    expect(sessionPaneSrc).toContain('border-accent/25 bg-elevated/95');
    expect(sessionPaneSrc).toContain('border-accent bg-accent text-accent-fg');
  });
});
