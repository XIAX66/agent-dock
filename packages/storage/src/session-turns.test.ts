import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_TURN_PREVIEW_BATCH, type AgentEvent } from '@agent-dock/agent-dock-shared';
import { createRepositories } from './index.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-dock-turns-'));
  tempDirs.push(dir);
  return join(dir, 'dock.sqlite');
}

describe('session_turns sidecar index, lazy backfill, preview, and centered jump window', () => {
  it('maintains session_turns incrementally on events.append and deduplicates consecutive same-taskId user texts', async () => {
    const repos = createRepositories(':memory:');
    try {
      const sessionId = 'ses_inc';
      const now = new Date().toISOString();
      await repos.sessions.save({
        id: sessionId,
        agentId: 'codex',
        state: 'completed',
        cwd: '/tmp/test',
        permissionMode: 'full-trust',
        runId: 'run_inc',
        createdAt: now,
        updatedAt: now
      });

      let seq = 0;
      const push = async (type: AgentEvent['type'], data: Record<string, unknown>) => {
        seq += 1;
        await repos.events.append({
          id: `evt_${seq}`,
          sessionId,
          sequence: seq,
          type,
          timestamp: `2026-12-22T00:00:${String(seq).padStart(2, '0')}.000Z`,
          data
        });
      };

      await push('status', { state: 'commands', availableCommands: [] });
      await push('text', { role: 'user', taskId: 't1', text: 'first prompt' });
      // Consecutive user text with same taskId should NOT duplicate turn entry
      await push('text', { role: 'user', taskId: 't1', text: 'continuation' });
      await push('thinking', { text: 'thinking...' });
      await push('text', { role: 'assistant', text: 'first answer' });
      await push('text', { role: 'user', taskId: 't2', text: 'second prompt', origin: 'assistant-reply' });
      await push('tool_call', { id: 'tc1', name: 'edit_file', status: 'completed', input: { path: 'src/foo/bar.ts' } });
      await push('text', { role: 'assistant', text: 'second answer' });

      const index = await repos.events.listTurnsIndex!(sessionId);
      expect(index.totalTurns).toBe(2);
      expect(index.totalEvents).toBe(seq);
      expect(index.latestSequence).toBe(seq);
      expect(index.turns.map(t => ({
        idx: t.turnIndex,
        turnId: t.turnId,
        start: t.startSequence,
        end: t.endSequence,
        origin: t.origin
      }))).toEqual([
        { idx: 1, turnId: 'turn-t1', start: 2, end: 5, origin: undefined },
        { idx: 2, turnId: 'turn-t2', start: 6, end: 8, origin: 'assistant-reply' }
      ]);

      const previews = await repos.events.getTurnsPreview!(sessionId, ['turn-t2', 'turn-t1']);
      expect(previews.map(p => p.turnId)).toEqual(['turn-t2', 'turn-t1']);
      expect(previews[0]?.userText).toBe('second prompt');
      expect(previews[0]?.assistantText).toBe('second answer');
      expect(previews[0]?.editedFiles).toEqual(['bar.ts']);
      expect(previews[1]?.userText).toBe('first prompt');
      expect(previews[1]?.assistantText).toBe('first answer');

      // Deleting session cleans up sidecar tables
      await repos.sessions.delete!(sessionId);
      const afterDelete = await repos.events.listTurnsIndex!(sessionId);
      expect(afterDelete.totalTurns).toBe(0);
      expect(afterDelete.turns).toEqual([]);
    } finally {
      repos.close();
    }
  });

  it('lazily backfills legacy sessions without touching events or blocking startup, and stays downgrade-safe', async () => {
    const dbPath = tempDbPath();
    // Simulate a legacy pre-upgrade database that ONLY has sessions/tasks/events and NO session_turns rows
    const rawDb = new Database(dbPath);
    rawDb.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, state TEXT NOT NULL, cwd TEXT NOT NULL, run_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, prompt TEXT NOT NULL, sent_prompt TEXT, final_text TEXT, status TEXT NOT NULL, origin TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE events (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, sequence INTEGER NOT NULL, type TEXT NOT NULL, timestamp TEXT NOT NULL, data TEXT NOT NULL, raw TEXT);
      CREATE UNIQUE INDEX events_session_seq ON events(session_id, sequence);
    `);
    const now = '2026-12-20T00:00:00.000Z';
    rawDb.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)').run('ses_legacy', 'codex', 'completed', '/tmp', 'run_1', now, now);
    const insertEvent = rawDb.prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, NULL)');
    const insertTask = rawDb.prepare('INSERT INTO tasks VALUES (?, ?, ?, NULL, ?, ?, NULL, ?, ?)');
    let seq = 0;
    for (let t = 1; t <= 25; t++) {
      insertTask.run(`legacy_t${t}`, 'ses_legacy', `Legacy prompt #${t}`, `Legacy final answer #${t}`, 'completed', now, now);
      seq += 1;
      insertEvent.run(`le_${seq}`, 'ses_legacy', seq, 'text', now, JSON.stringify({ role: 'user', taskId: `legacy_t${t}`, text: `Legacy prompt #${t}` }));
      seq += 1;
      insertEvent.run(`le_${seq}`, 'ses_legacy', seq, 'thinking', now, JSON.stringify({ text: `thinking ${t}` }));
      seq += 1;
      insertEvent.run(`le_${seq}`, 'ses_legacy', seq, 'text', now, JSON.stringify({ role: 'assistant', text: `Legacy final answer #${t}` }));
    }
    rawDb.close();

    // Open with new storage: must NOT backfill eagerly on startup
    const repos = createRepositories(dbPath);
    try {
      const inspectBefore = new Database(dbPath, { readonly: true });
      const rowsBefore = (inspectBefore.prepare('SELECT count(*) AS n FROM session_turns').get() as { n: number }).n;
      inspectBefore.close();
      expect(rowsBefore).toBe(0);

      // Append a new event to legacy session BEFORE backfill -> checkpoint must not skip legacy history
      await repos.events.append({
        id: 'le_new',
        sessionId: 'ses_legacy',
        sequence: seq + 1,
        type: 'text',
        timestamp: '2026-12-20T01:00:00.000Z',
        data: { role: 'user', taskId: 'legacy_t26', text: 'Legacy prompt #26' }
      });

      // First read triggers lazy backfill of all 26 turns
      const idx = await repos.events.listTurnsIndex!('ses_legacy');
      expect(idx.totalTurns).toBe(26);
      expect(idx.turns[0]?.turnId).toBe('turn-legacy_t1');
      expect(idx.turns[25]?.turnId).toBe('turn-legacy_t26');

      // Verify preview prefers tasks.final_text on backfilled turn
      const [p3] = await repos.events.getTurnsPreview!('ses_legacy', ['turn-legacy_t3']);
      expect(p3?.userText).toBe('Legacy prompt #3');
      expect(p3?.assistantText).toBe('Legacy final answer #3');

      // Subsequent append advances incrementally now that checkpoint is caught up
      await repos.events.append({
        id: 'le_new_2',
        sessionId: 'ses_legacy',
        sequence: seq + 2,
        type: 'text',
        timestamp: '2026-12-20T01:01:00.000Z',
        data: { role: 'user', taskId: 'legacy_t27', text: 'Legacy prompt #27' }
      });
      const idx2 = await repos.events.listTurnsIndex!('ses_legacy');
      expect(idx2.totalTurns).toBe(27);
      expect(idx2.turns[26]?.turnId).toBe('turn-legacy_t27');

      // Events table rows remain completely intact
      expect(await repos.events.countBySession('ses_legacy')).toBe(seq + 2);
    } finally {
      repos.close();
    }
  });

  it('supports aroundTurn/aroundSeq centered jump windows and after forward paging without pulling middle turns', async () => {
    const repos = createRepositories(':memory:');
    try {
      const sessionId = 'ses_jump';
      const now = new Date().toISOString();
      await repos.sessions.save({
        id: sessionId,
        agentId: 'codex',
        state: 'completed',
        cwd: '/tmp/test',
        permissionMode: 'full-trust',
        runId: 'run_jump',
        createdAt: now,
        updatedAt: now
      });

      let seq = 0;
      for (let t = 1; t <= 40; t++) {
        seq += 1;
        await repos.events.append({
          id: `e_${seq}`,
          sessionId,
          sequence: seq,
          type: 'text',
          timestamp: now,
          data: { role: 'user', taskId: `t_${t}`, text: `Turn ${t} prompt` }
        });
        seq += 1;
        await repos.events.append({
          id: `e_${seq}`,
          sessionId,
          sequence: seq,
          type: 'text',
          timestamp: now,
          data: { role: 'assistant', text: `Turn ${t} answer` }
        });
      }

      // Direct jump to Turn #3 with radius 2 -> should return Turns #1..#5 ONLY
      const jump3 = await repos.events.listTimelinePage!(sessionId, { aroundTurn: 'turn-t_3', radiusTurns: 2 });
      expect(jump3.anchorTurnId).toBe('turn-t_3');
      expect(jump3.hasMoreBefore).toBe(false);
      expect(jump3.hasMoreAfter).toBe(true);
      const turnIds3 = jump3.events
        .filter(e => e.type === 'text' && (e.data as Record<string, unknown>).role === 'user')
        .map(e => (e.data as Record<string, unknown>).taskId);
      expect(turnIds3).toEqual(['t_1', 't_2', 't_3', 't_4', 't_5']);

      // Forward paging via `after` from jump3.newestSequence -> Turns #6..#8
      const forward = await repos.events.listTimelinePage!(sessionId, { tailTurns: 3, after: jump3.newestSequence! });
      expect(forward.hasMoreBefore).toBe(true);
      expect(forward.hasMoreAfter).toBe(true);
      const forwardIds = forward.events
        .filter(e => e.type === 'text' && (e.data as Record<string, unknown>).role === 'user')
        .map(e => (e.data as Record<string, unknown>).taskId);
      expect(forwardIds).toEqual(['t_6', 't_7', 't_8']);

      // Direct jump to middle Turn #20 by aroundSeq -> Turns #18..#22
      const turn20Seq = (20 - 1) * 2 + 1;
      const jump20 = await repos.events.listTimelinePage!(sessionId, { aroundSeq: turn20Seq, radiusTurns: 2 });
      expect(jump20.anchorTurnId).toBe('turn-t_20');
      expect(jump20.hasMoreBefore).toBe(true);
      expect(jump20.hasMoreAfter).toBe(true);
      const turnIds20 = jump20.events
        .filter(e => e.type === 'text' && (e.data as Record<string, unknown>).role === 'user')
        .map(e => (e.data as Record<string, unknown>).taskId);
      expect(turnIds20).toEqual(['t_18', 't_19', 't_20', 't_21', 't_22']);

      // Batch preview caps at MAX_TURN_PREVIEW_BATCH
      const manyIds = Array.from({ length: 25 }, (_, i) => `turn-t_${i + 1}`);
      const capped = await repos.events.getTurnsPreview!(sessionId, manyIds);
      expect(capped.length).toBe(MAX_TURN_PREVIEW_BATCH);
    } finally {
      repos.close();
    }
  });
});
