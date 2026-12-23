import { describe, expect, it } from 'vitest';
import type { DockEvent } from './api';
import {
  expandVisibleCountForTurn,
  filterTasksForEventsWindow,
  INITIAL_VISIBLE_TURNS,
  mergeNewerEventsPage,
  mergeOlderEventsPage,
  resolveOmitHistoricalTasksBefore,
  sliceVisibleTurns
} from './timeline-window';
import { mergeEventBatch } from './event-buffer';
import { buildTimeline } from './timeline';
import type { Task } from './api';

function makeEvent(sequence: number, type: DockEvent['type'] = 'text', text = `msg-${sequence}`): DockEvent {
  return {
    id: `evt-${sequence}`,
    sequence,
    type,
    timestamp: `2026-12-20T00:00:${String(sequence % 60).padStart(2, '0')}.000Z`,
    data: { text }
  };
}

describe('timeline-window progressive turn window & pagination merge', () => {
  it('slices tail turns when conversation exceeds window and returns full list when within window', () => {
    const turns = Array.from({ length: 60 }, (_, idx) => ({ turnId: `turn-${idx + 1}` }));

    const initial = sliceVisibleTurns(turns, INITIAL_VISIBLE_TURNS);
    expect(initial.visibleTurns).toHaveLength(INITIAL_VISIBLE_TURNS);
    expect(initial.hiddenCount).toBe(60 - INITIAL_VISIBLE_TURNS);
    expect(initial.startIndex).toBe(60 - INITIAL_VISIBLE_TURNS);
    expect(initial.visibleTurns[0]?.turnId).toBe(`turn-${60 - INITIAL_VISIBLE_TURNS + 1}`);
    expect(initial.visibleTurns.at(-1)?.turnId).toBe('turn-60');

    const full = sliceVisibleTurns(turns, 100);
    expect(full.visibleTurns).toHaveLength(60);
    expect(full.hiddenCount).toBe(0);
    expect(full.startIndex).toBe(0);

    expect(sliceVisibleTurns([], 24)).toEqual({ visibleTurns: [], hiddenCount: 0, startIndex: 0 });
  });

  it('expands visible window minimally to reveal a target turn with upward buffer', () => {
    const turns = Array.from({ length: 80 }, (_, idx) => ({ turnId: `turn-${idx + 1}` }));

    // Target already visible inside tail 24 -> keeps current count
    expect(expandVisibleCountForTurn(turns, 24, 'turn-75', 4)).toBe(24);
    // Target at index 9 (turn-10) -> covers from index 5 (10 - 1 - 4 = 5) => 80 - 5 = 75
    expect(expandVisibleCountForTurn(turns, 24, 'turn-10', 4)).toBe(75);
    // Target at #1 -> covers all 80 turns
    expect(expandVisibleCountForTurn(turns, 24, 'turn-1', 4)).toBe(80);
    // Unknown target -> unchanged
    expect(expandVisibleCountForTurn(turns, 24, 'turn-missing', 4)).toBe(24);
  });

  it('prepends older event pages in sequence order, deduplicating bootstrap status events and preserving existing references', () => {
    const bootstrapCommands = makeEvent(1, 'status', 'commands');
    const tail1 = makeEvent(50, 'text', 'turn-50');
    const tail2 = makeEvent(51, 'text', 'reply-50');
    const current = [bootstrapCommands, tail1, tail2];

    const olderDupBootstrap = makeEvent(1, 'status', 'commands');
    const older2 = makeEvent(20, 'text', 'turn-20');
    const older3 = makeEvent(21, 'text', 'reply-20');

    const merged = mergeOlderEventsPage(current, [olderDupBootstrap, older2, older3]);
    expect(merged.map(e => e.sequence)).toEqual([1, 20, 21, 50, 51]);
    // Existing references must stay intact for WeakMap caches & memo stability
    expect(merged[0]).toBe(bootstrapCommands);
    expect(merged[3]).toBe(tail1);
    expect(merged[4]).toBe(tail2);

    // Pure prepend fast path
    const strictOlder = [makeEvent(10), makeEvent(11)];
    const fastMerged = mergeOlderEventsPage([tail1, tail2], strictOlder);
    expect(fastMerged.map(e => e.sequence)).toEqual([10, 11, 50, 51]);
    expect(fastMerged[2]).toBe(tail1);

    // Empty / duplicate page returns exact same array reference
    expect(mergeOlderEventsPage(current, [])).toBe(current);
    expect(mergeOlderEventsPage(current, [makeEvent(1), makeEvent(50)])).toBe(current);
  });

  it('prevents buildTimeline from synthesizing ghost user bubbles for unloaded older tasks during tail paging', () => {
    const bootstrapCommands: DockEvent = {
      id: 'evt-1',
      sequence: 1,
      type: 'status',
      timestamp: '2026-12-20T00:00:01.000Z',
      data: { state: 'commands', availableCommands: [] }
    };
    const tailUser: DockEvent = {
      id: 'evt-50',
      sequence: 50,
      type: 'text',
      timestamp: '2026-12-20T00:10:00.000Z',
      data: { role: 'user', taskId: 'task-2', text: 'turn 2 prompt' }
    };
    const tailAssistant: DockEvent = {
      id: 'evt-51',
      sequence: 51,
      type: 'text',
      timestamp: '2026-12-20T00:10:05.000Z',
      data: { role: 'assistant', text: 'turn 2 reply' }
    };
    const tasks: Task[] = [
      { id: 'task-1', sessionId: 'ses-1', prompt: 'turn 1 old prompt', status: 'completed', createdAt: '2026-12-20T00:01:00.000Z', updatedAt: '2026-12-20T00:01:10.000Z' },
      { id: 'task-2', sessionId: 'ses-1', prompt: 'turn 2 prompt', status: 'completed', createdAt: '2026-12-20T00:10:00.000Z', updatedAt: '2026-12-20T00:10:05.000Z' }
    ];

    const cutoff = resolveOmitHistoricalTasksBefore([bootstrapCommands, tailUser, tailAssistant], true, 50);
    expect(cutoff).toBe('2026-12-20T00:10:00.000Z');

    const pagedTimeline = buildTimeline([bootstrapCommands, tailUser, tailAssistant], tasks, [], { omitHistoricalTasksBefore: cutoff });
    expect(pagedTimeline.filter(e => e.type === 'text' && e.data.role === 'user').map(e => e.data.text)).toEqual(['turn 2 prompt']);

    // Once hasMore becomes false, cutoff is undefined and legacy fallback works as before
    expect(resolveOmitHistoricalTasksBefore([bootstrapCommands, tailUser, tailAssistant], false, 1)).toBeUndefined();
  });

  it('appends newer pages in detached window via mergeNewerEventsPage and isolates detached view from live SSE events', () => {
    // Detached window holds Turn #1..#5 (seq 1..10)
    const detachedStart = [makeEvent(1, 'text', 't1'), makeEvent(2, 'text', 'r1'), makeEvent(9, 'text', 't5'), makeEvent(10, 'text', 'r5')];
    const laterPage = [makeEvent(10, 'text', 'dup-r5'), makeEvent(11, 'text', 't6'), makeEvent(12, 'text', 'r6')];
    const forwardMerged = mergeNewerEventsPage(detachedStart, laterPage);
    expect(forwardMerged.map(e => e.sequence)).toEqual([1, 2, 9, 10, 11, 12]);
    // Preserves existing reference on duplicate sequence 10
    expect(forwardMerged[3]).toBe(detachedStart[3]);

    // Meanwhile, live tail cache (Turns #271..#300, seq 541..600) receives live SSE seq 601 & 602
    const liveTail = [makeEvent(599, 'text', 't300'), makeEvent(600, 'text', 'r300')];
    const sseIncoming = [makeEvent(601, 'text', 't301-live'), makeEvent(602, 'text', 'r301-live')];
    const updatedLiveTail = mergeEventBatch(liveTail, sseIncoming);

    // Live tail advances cleanly while detached window remains strictly bounded to [1..12] with zero SSE gap/corruption
    expect(updatedLiveTail.map(e => e.sequence)).toEqual([599, 600, 601, 602]);
    expect(forwardMerged.map(e => e.sequence)).toEqual([1, 2, 9, 10, 11, 12]);
    expect(updatedLiveTail.at(-1)!.sequence > liveTail.at(-1)!.sequence).toBe(true);
  });

  it('filters tasks for detached history window so out-of-window future/past tasks never synthesize ghost bubbles', () => {
    const detachedEvents: DockEvent[] = [
      { id: 'e3', sequence: 5, type: 'text', timestamp: '2026-12-20T00:03:00.000Z', data: { role: 'user', taskId: 'task-3', text: 'Turn 3 question' } },
      { id: 'e4', sequence: 6, type: 'text', timestamp: '2026-12-20T00:03:10.000Z', data: { role: 'assistant', text: 'Turn 3 answer' } }
    ];
    const allTasks: Task[] = [
      { id: 'task-1', sessionId: 'ses-1', prompt: 'Turn 1', status: 'completed', createdAt: '2026-12-20T00:01:00.000Z', updatedAt: '2026-12-20T00:01:10.000Z' },
      { id: 'task-3', sessionId: 'ses-1', prompt: 'Turn 3 question', status: 'completed', createdAt: '2026-12-20T00:03:00.000Z', updatedAt: '2026-12-20T00:03:10.000Z' },
      { id: 'task-300', sessionId: 'ses-1', prompt: 'Turn 300 latest', status: 'completed', createdAt: '2026-12-20T05:00:00.000Z', updatedAt: '2026-12-20T05:00:10.000Z' }
    ];

    const windowTasks = filterTasksForEventsWindow(detachedEvents, allTasks);
    expect(windowTasks.map(t => t.id)).toEqual(['task-3']);

    const detachedTimeline = buildTimeline(detachedEvents, windowTasks, []);
    const userBubbles = detachedTimeline.filter(e => e.type === 'text' && e.data.role === 'user').map(e => e.data.text);
    expect(userBubbles).toEqual(['Turn 3 question']);
  });
});
