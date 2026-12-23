/**
 * Reproducible long-conversation performance benchmark for AgentDock.
 *
 * Benchmarks realistic multi-turn conversations (500 / 2,000 / 5,000 / 15,000 events)
 * using an isolated in-memory SQLite database — never touches any user/daemon state.
 *
 * Usage (on-demand only; excluded from default `pnpm test` runs):
 *   pnpm exec vitest run --include 'apps/web/bench/long-conversation.bench.ts' apps/web/bench/long-conversation.bench.ts
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createRepositories, openDatabase } from '@agent-dock/agent-dock-storage';
import type { AgentEvent } from '@agent-dock/agent-dock-shared';
import {
  buildTimeline,
  buildTimelineSections,
  groupTimelineSections,
  type TimelineTurn
} from '../src/timeline';
import { commandsFromEvents, contextStatsFromEvents } from '../src/composer-utils';
import { buildCompressedTurnNavTicks, buildFullTurnNavItems, resolveActiveTurnIdFromOffsets, resolveActiveTurnIdFromViewport } from '../src/turn-nav-model';
import { filterTasksForEventsWindow, resolveOmitHistoricalTasksBefore } from '../src/timeline-window';
import type { DockEvent, Task } from '../src/api';
import { TimelineItem } from '../src/TimelineItems';
import { TooltipProvider } from '../src/HoverTooltip';

interface SyntheticFixture {
  sessionId: string;
  targetEvents: number;
  actualEvents: number;
  turnCount: number;
  tasks: Task[];
  events: AgentEvent[];
}

function generateSyntheticConversation(targetEvents: number): SyntheticFixture {
  const sessionId = `bench_ses_${targetEvents}`;
  const events: AgentEvent[] = [];
  const tasks: Task[] = [];
  let seq = 0;
  let tsMs = Date.parse('2026-12-20T08:00:00.000Z');
  const nextTs = (deltaMs = 120) => {
    tsMs += deltaMs;
    return new Date(tsMs).toISOString();
  };

  const pushEvent = (type: AgentEvent['type'], data: Record<string, unknown>, includeRaw = true) => {
    seq += 1;
    const rawEnvelope = includeRaw
      ? JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, seq, type, data } })
      : undefined;
    events.push({
      id: `evt_${targetEvents}_${seq}`,
      sessionId,
      sequence: seq,
      type,
      timestamp: nextTs(),
      data,
      ...(rawEnvelope ? { raw: rawEnvelope } : {})
    });
  };

  pushEvent('status', {
    state: 'commands',
    availableCommands: [
      { name: 'plan', description: 'Create implementation plan' },
      { name: 'review', description: 'Review current diff' },
      { name: 'compact', description: 'Compact context window' }
    ]
  });

  const eventsPerTurn = 50;
  const turnCount = Math.max(1, Math.round((targetEvents - 1) / eventsPerTurn));

  const codeSnippet = [
    '```ts',
    'export function computeOffset(items: readonly number[], target: number): number {',
    '  let low = 0;',
    '  let high = items.length - 1;',
    '  while (low <= high) {',
    '    const mid = (low + high) >>> 1;',
    '    if (items[mid]! <= target) low = mid + 1;',
    '    else high = mid - 1;',
    '  }',
    '  return Math.max(0, high);',
    '}',
    '```'
  ].join('\n');

  for (let turnIdx = 0; turnIdx < turnCount; turnIdx++) {
    const taskId = `task_${targetEvents}_${turnIdx + 1}`;
    const createdAt = nextTs(1000);
    const prompt = `Turn #${turnIdx + 1}: Inspect module_${turnIdx % 12}.ts, explain the state transitions, and optimize hot paths for large histories.`;

    pushEvent('text', { role: 'user', taskId, text: prompt });

    for (let t = 0; t < 16; t++) {
      pushEvent('thinking', {
        text: t === 0
          ? `**Analyzing turn ${turnIdx + 1} hot paths**\nChecking module_${turnIdx % 12}.ts `
          : `step ${t}: inspecting cache boundaries and render memo stability; `
      });
    }

    for (let toolIdx = 0; toolIdx < 3; toolIdx++) {
      const toolId = `tool_${turnIdx}_${toolIdx}`;
      const startedAt = nextTs(80);
      pushEvent('tool_call', {
        id: toolId,
        name: toolIdx === 0 ? 'read_file' : toolIdx === 1 ? 'grep_search' : 'run_command',
        status: 'running',
        startedAt,
        input: { path: `src/module_${turnIdx % 12}.ts`, line: (toolIdx + 1) * 40 }
      });
      pushEvent('tool_result', {
        id: toolId,
        name: toolIdx === 0 ? 'read_file' : toolIdx === 1 ? 'grep_search' : 'run_command',
        status: 'completed',
        startedAt,
        completedAt: nextTs(140),
        input: { path: `src/module_${turnIdx % 12}.ts`, line: (toolIdx + 1) * 40 },
        output: `Matched 12 lines in src/module_${turnIdx % 12}.ts\n` + '  const item = cache.get(key);\n'.repeat(18)
      });
    }

    const answerParts = [
      `### Summary for Turn #${turnIdx + 1}\n\n`,
      `I audited \`src/module_${turnIdx % 12}.ts\` and identified three bottlenecks:\n\n`,
      `1. **Unbounded initial payload**: fetching all historical events sequentially.\n`,
      `2. **Quadratic task lookup**: scanning \`tasks\` inside each turn loop.\n`,
      `3. **Full-DOM mount**: mounting every turn's Markdown and code blocks synchronously.\n\n`,
      `${codeSnippet}\n\n`,
      `Next step: verify edge cases with search, turn navigation, and inline annotations.\n`
    ];
    const fullAnswer = answerParts.join('');
    const chunkCount = 24;
    const chunkSize = Math.max(1, Math.ceil(fullAnswer.length / chunkCount));
    for (let c = 0; c < chunkCount; c++) {
      const slice = fullAnswer.slice(c * chunkSize, (c + 1) * chunkSize);
      if (slice) pushEvent('text', { role: 'assistant', text: slice });
    }

    pushEvent('status', { state: 'usage', used: 12_000 + turnIdx * 450, size: 200_000 });
    pushEvent('status', { state: 'turn_usage', outputTokens: 280, generationMs: 4_200 });
    const updatedAt = nextTs(200);
    pushEvent('completed', { taskId, status: 'completed' });

    tasks.push({
      id: taskId,
      sessionId,
      prompt,
      status: 'completed',
      createdAt,
      updatedAt
    });
  }

  return {
    sessionId,
    targetEvents,
    actualEvents: events.length,
    turnCount,
    tasks,
    events
  };
}

function measureMedian(fn: () => void, runs = 5): number {
  const samples: number[] = [];
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    fn();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)]!;
}

async function measureAsyncMedian<T>(fn: () => Promise<T>, runs = 5): Promise<{ ms: number; value: T }> {
  const samples: number[] = [];
  let lastValue!: T;
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    lastValue = await fn();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  return { ms: samples[Math.floor(samples.length / 2)]!, value: lastValue };
}

function renderTurnsToMarkup(turns: readonly TimelineTurn[], sessionId: string): { ms: number; htmlBytes: number; domElementsApprox: number } {
  const start = performance.now();
  const nodes = turns.flatMap(turn =>
    turn.sections
      .filter((section): section is Extract<typeof section, { kind: 'event' }> => section.kind === 'event')
      .map(section =>
        createElement(TimelineItem, {
          key: section.event.id,
          event: section.event,
          final: section.final,
          replay: true,
          sessionId
        })
      )
  );
  const html = renderToStaticMarkup(createElement(TooltipProvider, null, ...nodes));
  const ms = performance.now() - start;
  const domElementsApprox = (html.match(/<[a-zA-Z][^>]*>/g) ?? []).length;
  return { ms, htmlBytes: Buffer.byteLength(html, 'utf8'), domElementsApprox };
}

describe('Long-conversation performance benchmark', () => {
  it('measures storage/API payload, state pipeline, streaming tick, and React render cost across 500/2000/5000/15000 events', async () => {
    const sizes = [500, 2_000, 5_000, 15_000];
    const lines: string[] = ['', '=== AgentDock Long-Conversation Performance Benchmark ===', ''];

    for (const targetSize of sizes) {
      const fixture = generateSyntheticConversation(targetSize);
      const repos = createRepositories(':memory:');

      try {
        const now = new Date().toISOString();
        await repos.sessions.save({
          id: fixture.sessionId,
          agentId: 'codex',
          state: 'completed',
          cwd: '/tmp/bench',
          permissionMode: 'full-trust',
          runId: 'run_bench',
          createdAt: now,
          updatedAt: now
        });
        for (const task of fixture.tasks) {
          await repos.tasks.save({
            id: task.id,
            sessionId: task.sessionId,
            prompt: task.prompt,
            status: task.status,
            createdAt: task.createdAt,
            updatedAt: task.updatedAt
          });
        }
        for (const evt of fixture.events) {
          await repos.events.append(evt);
        }

        // 1. Legacy endpoint: compact=thinking (full history, unmerged text, includes raw)
        const legacyQuery = await measureAsyncMedian(() => repos.events.listCompacted(fixture.sessionId, 0), 5);
        const legacyJson = JSON.stringify(legacyQuery.value);
        const legacyPayloadKb = Buffer.byteLength(legacyJson, 'utf8') / 1024;
        const legacyParseMs = measureMedian(() => { JSON.parse(legacyJson); }, 5);

        // 2. Optimized endpoint (when implemented): listTimelinePage (tailTurns=30) + listCompactedTimeline (full)
        const repoAny = repos.events as unknown as {
          listTimelinePage?: (id: string, opts: { tailTurns: number; before?: number }) => Promise<{ events: AgentEvent[]; hasMore: boolean; oldestSequence: number | null; totalEvents: number; totalTurns: number }>;
          listCompactedTimeline?: (id: string, after?: number) => Promise<AgentEvent[]>;
        };
        const hasTimelinePage = typeof repoAny.listTimelinePage === 'function';
        let pageQueryMs = legacyQuery.ms;
        let pagePayloadKb = legacyPayloadKb;
        let pageParseMs = legacyParseMs;
        let pageEventCount = legacyQuery.value.length;
        let pageEvents: DockEvent[] = legacyQuery.value as DockEvent[];
        let pageHasMore = false;
        let pageOldestSequence: number | null = null;
        let fullTimelineKb = legacyPayloadKb;
        let fullTimelineMs = legacyQuery.ms;
        let fullTimelineCount = legacyQuery.value.length;

        if (hasTimelinePage && repoAny.listTimelinePage && repoAny.listCompactedTimeline) {
          const pageRes = await measureAsyncMedian(() => repoAny.listTimelinePage!(fixture.sessionId, { tailTurns: 30 }), 5);
          pageQueryMs = pageRes.ms;
          const pageJson = JSON.stringify(pageRes.value);
          pagePayloadKb = Buffer.byteLength(pageJson, 'utf8') / 1024;
          pageParseMs = measureMedian(() => { JSON.parse(pageJson); }, 5);
          pageEventCount = pageRes.value.events.length;
          pageEvents = pageRes.value.events as DockEvent[];
          pageHasMore = pageRes.value.hasMore;
          pageOldestSequence = pageRes.value.oldestSequence;

          const fullRes = await measureAsyncMedian(() => repoAny.listCompactedTimeline!(fixture.sessionId, 0), 5);
          fullTimelineMs = fullRes.ms;
          fullTimelineKb = Buffer.byteLength(JSON.stringify(fullRes.value), 'utf8') / 1024;
          fullTimelineCount = fullRes.value.length;
        }

        // 3. Frontend state pipeline on full legacy events vs paged events
        const legacyDockEvents = legacyQuery.value as DockEvent[];
        let builtTurns: TimelineTurn[] = [];
        const fullPipelineMs = measureMedian(() => {
          const coldEvents = legacyDockEvents.length
            ? [{ ...legacyDockEvents[0]! }, ...legacyDockEvents.slice(1)]
            : [];
          const tl = buildTimeline(coldEvents, fixture.tasks);
          const sections = buildTimelineSections(tl, fixture.tasks);
          builtTurns = groupTimelineSections(sections);
          contextStatsFromEvents(coldEvents);
          commandsFromEvents(coldEvents);
        }, 5);

        let pagedTurns: TimelineTurn[] = [];
        const omitHistoricalTasksBefore = resolveOmitHistoricalTasksBefore(pageEvents, pageHasMore, pageOldestSequence);
        const pagedPipelineMs = measureMedian(() => {
          const coldEvents = pageEvents.length
            ? [{ ...pageEvents[0]! }, ...pageEvents.slice(1)]
            : [];
          const tl = buildTimeline(coldEvents, fixture.tasks, [], {
            ...(omitHistoricalTasksBefore ? { omitHistoricalTasksBefore } : {})
          });
          const sections = buildTimelineSections(tl, fixture.tasks);
          pagedTurns = groupTimelineSections(sections);
          contextStatsFromEvents(coldEvents);
          commandsFromEvents(coldEvents);
        }, 5);

        // 4. Streaming incremental tick cost (appending 1 text chunk to loaded history)
        const baseEvents = [...legacyDockEvents];
        buildTimeline(baseEvents, fixture.tasks);
        const streamNext: DockEvent = {
          id: `evt_stream_${targetSize}`,
          sessionId: fixture.sessionId,
          sequence: fixture.actualEvents + 1,
          type: 'text',
          timestamp: new Date(Date.parse('2026-12-20T12:00:00.000Z')).toISOString(),
          data: { role: 'assistant', text: ' streaming token' }
        };
        const streamTickFullMs = measureMedian(() => {
          const nextEvents = [...baseEvents, streamNext];
          const tl = buildTimeline(nextEvents, fixture.tasks);
          const sections = buildTimelineSections(tl, fixture.tasks);
          groupTimelineSections(sections);
        }, 5);

        // 5. React initial render cost: ALL turns vs windowed tail (24 turns)
        const fullRender = renderTurnsToMarkup(builtTurns, fixture.sessionId);
        const windowedTurns = pagedTurns.slice(-24);
        const windowedRender = renderTurnsToMarkup(windowedTurns, fixture.sessionId);

        // 6. TurnNav active-turn resolution cost (100 scroll frames): legacy O(N) vs cached O(log N) binary search
        const fakeRects = builtTurns.map((turn, idx) => ({
          turnId: turn.turnId,
          top: idx * 320 - 1500,
          bottom: (idx + 1) * 320 - 1500
        }));
        const fakeOffsets = builtTurns.map((turn, idx) => ({
          turnId: turn.turnId,
          top: idx * 320,
          bottom: (idx + 1) * 320
        }));
        const navResolveLegacyMs = measureMedian(() => {
          for (let f = 0; f < 100; f++) {
            resolveActiveTurnIdFromViewport({
              rects: fakeRects,
              containerHeight: 800,
              scrollBottomGap: 1200
            });
          }
        }, 5);
        const navResolveBinaryMs = measureMedian(() => {
          for (let f = 0; f < 100; f++) {
            resolveActiveTurnIdFromOffsets({
              offsets: fakeOffsets,
              scrollTop: 1500,
              containerHeight: 800,
              scrollBottomGap: 1200
            });
          }
        }, 5);

        const payloadReductionPct = legacyPayloadKb > 0 ? ((1 - pagePayloadKb / legacyPayloadKb) * 100).toFixed(1) : '0.0';
        const domReductionPct = fullRender.domElementsApprox > 0
          ? ((1 - windowedRender.domElementsApprox / fullRender.domElementsApprox) * 100).toFixed(1)
          : '0.0';

        lines.push(`--- Dataset: ~${targetSize} events (actual=${fixture.actualEvents}, turns=${fixture.turnCount}) ---`);
        lines.push(`  [Storage/API Legacy compact=thinking] query=${legacyQuery.ms.toFixed(2)}ms | events=${legacyQuery.value.length} | payload=${legacyPayloadKb.toFixed(1)} KB | JSON.parse=${legacyParseMs.toFixed(2)}ms`);
        if (hasTimelinePage) {
          lines.push(`  [Storage/API compact=timeline full  ] query=${fullTimelineMs.toFixed(2)}ms | events=${fullTimelineCount} | payload=${fullTimelineKb.toFixed(1)} KB`);
          lines.push(`  [Storage/API tailTurns=30 initial   ] query=${pageQueryMs.toFixed(2)}ms | events=${pageEventCount} | payload=${pagePayloadKb.toFixed(1)} KB (-${payloadReductionPct}%) | JSON.parse=${pageParseMs.toFixed(2)}ms`);
        }
        lines.push(`  [Frontend Pipeline cold (full)      ] ${fullPipelineMs.toFixed(2)}ms (turns=${builtTurns.length})`);
        if (hasTimelinePage) {
          lines.push(`  [Frontend Pipeline cold (tail 30)   ] ${pagedPipelineMs.toFixed(2)}ms (turns=${pagedTurns.length})`);
        }
        lines.push(`  [Frontend Stream 1-token tick (full)] ${streamTickFullMs.toFixed(2)}ms`);
        lines.push(`  [React Render ALL turns (${builtTurns.length})] ${fullRender.ms.toFixed(2)}ms | html=${(fullRender.htmlBytes / 1024).toFixed(1)} KB | ~DOM nodes=${fullRender.domElementsApprox}`);
        lines.push(`  [React Render Windowed (${windowedTurns.length})  ] ${windowedRender.ms.toFixed(2)}ms | html=${(windowedRender.htmlBytes / 1024).toFixed(1)} KB | ~DOM nodes=${windowedRender.domElementsApprox} (-${domReductionPct}%)`);
        lines.push(`  [TurnNav active-turn x100 frames    ] linear=${navResolveLegacyMs.toFixed(3)}ms | cached-binary=${navResolveBinaryMs.toFixed(3)}ms`);
        lines.push('');

        expect(builtTurns.length).toBe(fixture.turnCount);
      } finally {
        repos.close();
      }
    }

    console.log(lines.join('\n'));
  }, 60_000);

  it('benchmarks 300-turn (15,000 events) legacy lazy backfill, full turns-index, hover batch preview, and direct jump to Turn #3', async () => {
    const fixture = generateSyntheticConversation(15_000);
    const dir = mkdtempSync(join(tmpdir(), 'agent-dock-bench-v2-'));
    const dbPath = join(dir, 'legacy-300-turns.sqlite');

    try {
      // 1. Seed a legacy database directly into events/tasks WITHOUT session_turns rows
      const rawDb = openDatabase(dbPath);
      rawDb.pragma('journal_mode = WAL');
      rawDb.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, state TEXT NOT NULL, cwd TEXT NOT NULL, run_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE tasks (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, prompt TEXT NOT NULL, sent_prompt TEXT, final_text TEXT, status TEXT NOT NULL, origin TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE events (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, sequence INTEGER NOT NULL, type TEXT NOT NULL, timestamp TEXT NOT NULL, data TEXT NOT NULL, raw TEXT);
        CREATE UNIQUE INDEX events_session_seq ON events(session_id, sequence);
      `);
      const now = new Date().toISOString();
      rawDb.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)').run(fixture.sessionId, 'codex', 'completed', '/tmp/bench', 'run_bench', now, now);
      const insTask = rawDb.prepare('INSERT INTO tasks VALUES (?, ?, ?, NULL, NULL, ?, NULL, ?, ?)');
      const insEvent = rawDb.prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?)');
      rawDb.transaction(() => {
        for (const task of fixture.tasks) {
          insTask.run(task.id, task.sessionId, task.prompt, task.status, task.createdAt, task.updatedAt);
        }
        for (const evt of fixture.events) {
          insEvent.run(evt.id, evt.sessionId, evt.sequence, evt.type, evt.timestamp, JSON.stringify(evt.data), evt.raw ?? null);
        }
      })();
      rawDb.close();

      // Open with new storage: startup must stay fast (no eager backfill)
      const openStart = performance.now();
      const repos = createRepositories(dbPath);
      const openMs = performance.now() - openStart;

      try {
        // 2. Cold first-time lazy backfill latency on 300-turn (15,000 events) legacy session
        const backfillStart = performance.now();
        const firstIndex = await repos.events.listTurnsIndex!(fixture.sessionId);
        const coldLazyBackfillMs = performance.now() - backfillStart;

        // 3. Warm full turns-index query latency & payload size
        const warmIndex = await measureAsyncMedian(() => repos.events.listTurnsIndex!(fixture.sessionId), 5);
        const indexJson = JSON.stringify(warmIndex.value);
        const indexPayloadKb = Buffer.byteLength(indexJson, 'utf8') / 1024;

        // 4. Hover batch preview latency & payload (target Turn #3 + ±4 neighbors = 8 turns)
        const previewIds = warmIndex.value.turns.slice(0, 8).map(t => t.turnId);
        const previewRes = await measureAsyncMedian(() => repos.events.getTurnsPreview!(fixture.sessionId, previewIds), 5);
        const previewPayloadKb = Buffer.byteLength(JSON.stringify({ previews: previewRes.value }), 'utf8') / 1024;

        // 5. Direct jump to Turn #3 (aroundTurn + radiusTurns=5 -> Turns #1..#8 ONLY!)
        const turn3Id = warmIndex.value.turns[2]!.turnId;
        const jumpRes = await measureAsyncMedian(
          () => repos.events.listTimelinePage!(fixture.sessionId, { aroundTurn: turn3Id, radiusTurns: 5 }),
          5
        );
        const jumpJson = JSON.stringify(jumpRes.value);
        const jumpPayloadKb = Buffer.byteLength(jumpJson, 'utf8') / 1024;
        const jumpParseMs = measureMedian(() => { JSON.parse(jumpJson); }, 5);

        // Frontend detached pipeline + React SSR render for Turn #3 jump window
        const jumpEvents = jumpRes.value.events as DockEvent[];
        const jumpTasks = filterTasksForEventsWindow(jumpEvents, fixture.tasks);
        let jumpTurns: TimelineTurn[] = [];
        const jumpPipelineMs = measureMedian(() => {
          const cold = jumpEvents.length ? [{ ...jumpEvents[0]! }, ...jumpEvents.slice(1)] : [];
          const tl = buildTimeline(cold, jumpTasks, []);
          const sections = buildTimelineSections(tl, jumpTasks);
          jumpTurns = groupTimelineSections(sections);
        }, 5);
        const jumpRender = renderTurnsToMarkup(jumpTurns, fixture.sessionId);

        // Build full 300-turn TurnNavRail items from turns-index + loaded tail 30 turns
        const tailPage = await repos.events.listTimelinePage!(fixture.sessionId, { tailTurns: 30 });
        const tailEvents = tailPage.events as DockEvent[];
        const omitBefore = resolveOmitHistoricalTasksBefore(tailEvents, tailPage.hasMore, tailPage.oldestSequence);
        const tailTurns = groupTimelineSections(
          buildTimelineSections(buildTimeline(tailEvents, fixture.tasks, [], { ...(omitBefore ? { omitHistoricalTasksBefore: omitBefore } : {}) }), fixture.tasks)
        );
        const previewMap = new Map(previewRes.value.map(p => [p.turnId, p]));
        let fullRailItemsCount = 0;
        let compressedBucketCount = 0;
        let compressionStep = 1;
        const fullRailBuildMs = measureMedian(() => {
          const fullItems = buildFullTurnNavItems({
            turnsIndex: warmIndex.value,
            loadedTurns: tailTurns,
            previewsByTurnId: previewMap,
            sessionBusy: false
          });
          const plan = buildCompressedTurnNavTicks(fullItems, turn3Id);
          fullRailItemsCount = fullItems.length;
          compressedBucketCount = plan.buckets.length;
          compressionStep = plan.step;
        }, 5);

        // Compare against legacy full-load cost on the same 300-turn DB
        const legacyFull = await measureAsyncMedian(() => repos.events.listCompacted(fixture.sessionId, 0), 5);
        const legacyFullKb = Buffer.byteLength(JSON.stringify(legacyFull.value), 'utf8') / 1024;

        console.log([
          '',
          `=== AgentDock v2 Full-Scale Index & Jump-to-Turn #3 Benchmark (${fixture.turnCount} turns / ${fixture.actualEvents} events) ===`,
          `  [Storage open (zero eager backfill)     ] ${openMs.toFixed(2)}ms`,
          `  [Legacy cold lazy backfill (1st read)   ] ${coldLazyBackfillMs.toFixed(2)}ms (indexed ${firstIndex.totalTurns} turns / ${firstIndex.totalEvents} events)`,
          `  [Warm GET /turns-index (full ${warmIndex.value.totalTurns} turns) ] query=${warmIndex.ms.toFixed(2)}ms | payload=${indexPayloadKb.toFixed(1)} KB`,
          `  [Hover GET /turns-preview (${previewIds.length} turns)    ] query=${previewRes.ms.toFixed(2)}ms | payload=${previewPayloadKb.toFixed(1)} KB`,
          `  [Direct jump to Turn #3 (aroundTurn, r=5)] query=${jumpRes.ms.toFixed(2)}ms | events=${jumpRes.value.events.length} | turns=${jumpTurns.length} | payload=${jumpPayloadKb.toFixed(1)} KB (vs legacy ${legacyFullKb.toFixed(1)} KB, -${((1 - jumpPayloadKb / legacyFullKb) * 100).toFixed(1)}%) | JSON.parse=${jumpParseMs.toFixed(2)}ms`,
          `  [Detached Turn #3 frontend pipeline     ] ${jumpPipelineMs.toFixed(2)}ms | React render=${jumpRender.ms.toFixed(2)}ms | html=${(jumpRender.htmlBytes / 1024).toFixed(1)} KB | ~DOM nodes=${jumpRender.domElementsApprox}`,
          `  [Full ${fullRailItemsCount}-turn TurnNavRail + compression ] ${fullRailBuildMs.toFixed(2)}ms (step=${compressionStep}, visual ticks=${compressedBucketCount})`,
          ''
        ].join('\n'));

        expect(firstIndex.totalTurns).toBe(fixture.turnCount);
        expect(compressedBucketCount).toBeLessThanOrEqual(30);
        expect(jumpRes.value.anchorTurnId).toBe(turn3Id);
        expect(jumpRes.value.hasMoreBefore).toBe(false);
        expect(jumpRes.value.hasMoreAfter).toBe(true);
        expect(jumpTurns.length).toBe(8);
      } finally {
        repos.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
