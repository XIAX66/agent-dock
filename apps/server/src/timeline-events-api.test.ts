import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import { buildApp } from './app.js';

vi.mock('node:os', async () => {
  const actual = await vi.importActual<typeof import('node:os')>('node:os');
  return {
    ...actual,
    // 严格隔离用户主目录，防止 buildApp 启动清理扫描或删除开发者真实的 ~/.agentdock/uploads。
    homedir: vi.fn(() => actual.homedir())
  };
});

const apps: Array<{ close(): Promise<void> }> = [];
const reposToClose: Array<{ close(): void }> = [];
const tempHomes: string[] = [];

beforeEach(() => {
  const isolatedHome = mkdtempSync(join(tmpdir(), 'agent-dock-timeline-api-home-'));
  tempHomes.push(isolatedHome);
  vi.mocked(homedir).mockReturnValue(isolatedHome);
});

afterEach(async () => {
  await Promise.all(apps.splice(0).map(app => app.close()));
  for (const repo of reposToClose.splice(0)) repo.close();
  while (tempHomes.length) {
    rmSync(tempHomes.pop()!, { recursive: true, force: true });
  }
  vi.mocked(homedir).mockReset();
});

describe('GET /api/sessions/:id/events compact=timeline & tailTurns API', () => {
  it('returns compacted tail pages, supports before cursor pagination, and validates bounds', async () => {
    const repos = createRepositories(':memory:');
    reposToClose.push(repos);

    const sessionId = 'ses_api_paged';
    const now = new Date().toISOString();
    await repos.sessions.save({
      id: sessionId,
      agentId: 'codex',
      state: 'completed',
      cwd: '/tmp/test',
      permissionMode: 'full-trust',
      runId: 'run_1',
      createdAt: now,
      updatedAt: now
    });

    let seq = 0;
    const append = async (type: 'status' | 'text' | 'thinking', data: Record<string, unknown>) => {
      seq += 1;
      await repos.events.append({
        id: `evt_${seq}`,
        sessionId,
        sequence: seq,
        type,
        timestamp: `2026-12-20T00:00:${String(seq).padStart(2, '0')}.000Z`,
        data,
        raw: JSON.stringify({ seq, envelope: 'should-be-omitted-for-timeline' })
      });
    };

    await append('status', { state: 'commands', availableCommands: [{ name: 'plan', description: 'Plan' }] });
    for (let t = 1; t <= 4; t++) {
      await append('text', { role: 'user', taskId: `task_${t}`, text: `prompt-${t}` });
      await append('thinking', { text: `th-${t}-a ` });
      await append('thinking', { text: `th-${t}-b` });
      await append('text', { role: 'assistant', text: `reply-${t}-a ` });
      await append('text', { role: 'assistant', text: `reply-${t}-b` });
    }

    const runtime = {
      getCompactedEvents: (id: string, after = 0, opts?: any) => repos.events.listCompacted(id, after, opts),
      getCompactedTimelineEvents: (id: string, after = 0, opts?: any) => repos.events.listCompactedTimeline!(id, after, opts),
      getTimelineEventsPage: (id: string, opts: { tailTurns: number; before?: number }, transformOpts?: any) => repos.events.listTimelinePage!(id, opts, transformOpts),
      getRecentEvents: (id: string, limit: number, before?: number) => repos.events.listRecent(id, limit, before),
      getEventPage: (id: string, after: number, limit: number) => repos.events.listPage(id, { after, limit }),
      maxEventSequence: (id: string) => repos.events.maxSequence(id)
    } as any;

    const app = await buildApp(runtime, { lark: { env: {} } });
    apps.push(app);

    // 1. Initial tail page (last 2 turns)
    const res1 = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}/events?compact=timeline&tailTurns=2`
    });
    expect(res1.statusCode).toBe(200);
    const page1 = res1.json() as { events: Array<{ sequence: number; type: string; data: Record<string, unknown>; raw?: string }>; hasMore: boolean; oldestSequence: number | null; totalTurns: number; totalEvents: number };
    expect(page1.hasMore).toBe(true);
    expect(page1.totalTurns).toBe(4);
    expect(page1.totalEvents).toBe(seq);
    // Preserves bootstrap commands status event at sequence 1
    expect(page1.events[0]?.sequence).toBe(1);
    expect(page1.events[0]?.type).toBe('status');
    // Omits raw envelopes and merges assistant text chunks
    for (const evt of page1.events) {
      expect(evt.raw).toBeUndefined();
    }
    const assistantReplies1 = page1.events
      .filter(e => e.type === 'text' && e.data.role === 'assistant')
      .map(e => e.data.text);
    expect(assistantReplies1).toEqual(['reply-3-a reply-3-b', 'reply-4-a reply-4-b']);

    // 2. Older page via before cursor
    const res2 = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}/events?compact=timeline&tailTurns=2&before=${page1.oldestSequence}`
    });
    expect(res2.statusCode).toBe(200);
    const page2 = res2.json() as typeof page1;
    expect(page2.hasMore).toBe(false);
    const assistantReplies2 = page2.events
      .filter(e => e.type === 'text' && e.data.role === 'assistant')
      .map(e => e.data.text);
    expect(assistantReplies2).toEqual(['reply-1-a reply-1-b', 'reply-2-a reply-2-b']);

    // 3. Incremental compact=timeline&after=... returns compacted array
    const resInc = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}/events?compact=timeline&after=${page1.oldestSequence! - 1}`
    });
    expect(resInc.statusCode).toBe(200);
    const inc = resInc.json() as Array<{ sequence: number; raw?: string }>;
    expect(Array.isArray(inc)).toBe(true);
    expect(inc.length).toBeGreaterThan(0);
    expect(inc.every(e => e.raw === undefined)).toBe(true);

    // 4. Invalid tailTurns / before validation
    const badTurns = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}/events?compact=timeline&tailTurns=999`
    });
    expect(badTurns.statusCode).toBe(400);

    const badBefore = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}/events?compact=timeline&tailTurns=10&before=0`
    });
    expect(badBefore.statusCode).toBe(400);

    // Invalid after parameter on compact=timeline, compact=thinking, and raw streams -> 400
    for (const badUrl of [
      `/api/sessions/${sessionId}/events?compact=timeline&after=not-a-number`,
      `/api/sessions/${sessionId}/events?compact=timeline&after=-1`,
      `/api/sessions/${sessionId}/events?compact=thinking&after=1.5`,
      `/api/sessions/${sessionId}/events?after=-2`
    ]) {
      const badAfter = await app.inject({ method: 'GET', url: badUrl });
      expect(badAfter.statusCode).toBe(400);
    }
  });

  it('serves turns-index, batched turns-preview, centered aroundTurn/aroundSeq jump windows, forward after paging, and share redaction', async () => {
    const repos = createRepositories(':memory:');
    reposToClose.push(repos);

    const sessionId = 'ses_full_nav';
    const now = new Date().toISOString();
    const session = {
      id: sessionId,
      agentId: 'codex',
      state: 'completed' as const,
      cwd: '/tmp/secret-workspace',
      permissionMode: 'full-trust' as const,
      runId: 'run_nav',
      createdAt: now,
      updatedAt: now
    };
    await repos.sessions.save(session);

    let seq = 0;
    for (let t = 1; t <= 12; t++) {
      seq += 1;
      await repos.events.append({
        id: `e_${seq}`,
        sessionId,
        sequence: seq,
        type: 'text',
        timestamp: `2026-12-22T00:00:${String(t).padStart(2, '0')}.000Z`,
        data: {
          role: 'user',
          taskId: `t_${t}`,
          text: `[文件] /Users/secret/private-${t}.txt\nQuestion for turn ${t}`
        }
      });
      seq += 1;
      await repos.events.append({
        id: `e_${seq}`,
        sessionId,
        sequence: seq,
        type: 'text',
        timestamp: `2026-12-22T00:00:${String(t).padStart(2, '0')}.500Z`,
        data: {
          role: 'assistant',
          text: `Answer for turn ${t}`
        }
      });
    }

    const runtime = {
      getSession: (id: string) => repos.sessions.get(id),
      getCompactedEvents: (id: string, after = 0, opts?: any) => repos.events.listCompacted(id, after, opts),
      getCompactedTimelineEvents: (id: string, after = 0, opts?: any) => repos.events.listCompactedTimeline!(id, after, opts),
      getTimelineEventsPage: (id: string, opts: any, transformOpts?: any) => repos.events.listTimelinePage!(id, opts, transformOpts),
      getTurnsIndex: (id: string) => repos.events.listTurnsIndex!(id),
      getTurnsPreview: (id: string, turnIds: string[], opts?: any) => repos.events.getTurnsPreview!(id, turnIds, opts),
      getRecentEvents: (id: string, limit: number, before?: number) => repos.events.listRecent(id, limit, before),
      getEventPage: (id: string, after: number, limit: number) => repos.events.listPage(id, { after, limit }),
      maxEventSequence: (id: string) => repos.events.maxSequence(id)
    } as any;

    const app = await buildApp(runtime, { lark: { env: {} } });
    apps.push(app);

    // 1. Full lightweight turns-index (all 12 turns, no full text)
    const idxRes = await app.inject({ method: 'GET', url: `/api/sessions/${sessionId}/turns-index` });
    expect(idxRes.statusCode).toBe(200);
    const idx = idxRes.json() as { totalTurns: number; turns: Array<{ turnIndex: number; turnId: string; startSequence: number }> };
    expect(idx.totalTurns).toBe(12);
    expect(idx.turns[0]?.turnId).toBe('turn-t_1');
    expect(idx.turns[11]?.turnId).toBe('turn-t_12');
    expect(JSON.stringify(idx)).not.toContain('Question for turn');

    // 2. Batched preview & max batch validation
    const prevRes = await app.inject({ method: 'GET', url: `/api/sessions/${sessionId}/turns-preview?turnIds=turn-t_2,turn-t_3` });
    expect(prevRes.statusCode).toBe(200);
    const prevBody = prevRes.json() as { previews: Array<{ turnId: string; userText: string; assistantText: string }> };
    expect(prevBody.previews.map(p => p.turnId)).toEqual(['turn-t_2', 'turn-t_3']);
    expect(prevBody.previews[1]?.assistantText).toBe('Answer for turn 3');

    const tooMany = Array.from({ length: 17 }, (_, i) => `turn-t_${i + 1}`).join(',');
    const badPrev = await app.inject({ method: 'GET', url: `/api/sessions/${sessionId}/turns-preview?turnIds=${tooMany}` });
    expect(badPrev.statusCode).toBe(400);

    // 3. Centered aroundTurn jump window + forward after paging
    const jumpRes = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}/events?compact=timeline&aroundTurn=turn-t_3&radiusTurns=2`
    });
    expect(jumpRes.statusCode).toBe(200);
    const jumpPage = jumpRes.json() as {
      events: Array<{ sequence: number; data: Record<string, unknown> }>;
      hasMoreBefore: boolean;
      hasMoreAfter: boolean;
      anchorTurnId: string;
      newestSequence: number;
    };
    expect(jumpPage.anchorTurnId).toBe('turn-t_3');
    expect(jumpPage.hasMoreBefore).toBe(false);
    expect(jumpPage.hasMoreAfter).toBe(true);

    const laterRes = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}/events?compact=timeline&tailTurns=3&after=${jumpPage.newestSequence}`
    });
    expect(laterRes.statusCode).toBe(200);
    const laterPage = laterRes.json() as {
      events: Array<{ data: Record<string, unknown> }>;
      hasMoreBefore: boolean;
      hasMoreAfter: boolean;
    };
    expect(laterPage.hasMoreBefore).toBe(true);
    expect(laterPage.hasMoreAfter).toBe(true);
    const laterTasks = laterPage.events.filter(e => e.data.role === 'user').map(e => e.data.taskId);
    expect(laterTasks).toEqual(['t_6', 't_7', 't_8']);

    // Unknown aroundTurn -> 404, conflicting params -> 400
    const missingTurn = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}/events?compact=timeline&aroundTurn=turn-nonexistent`
    });
    expect(missingTurn.statusCode).toBe(404);
    const badCombo = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}/events?compact=timeline&aroundTurn=turn-t_3&before=5`
    });
    expect(badCombo.statusCode).toBe(400);

    // 4. Share-link redaction on turns-preview and aroundTurn events
    const shareApp = await buildApp(runtime, { lark: { env: {} } });
    shareApp.addHook('preHandler', async request => {
      (request as unknown as { webClaim?: { kind: string; sessionId: string } }).webClaim = { kind: 'session', sessionId };
    });
    apps.push(shareApp);

    const sharePrev = await shareApp.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}/turns-preview?turnIds=turn-t_3`
    });
    expect(sharePrev.statusCode).toBe(200);
    const sharePrevBody = sharePrev.json() as { previews: Array<{ userText: string }> };
    expect(sharePrevBody.previews[0]?.userText).toContain('[文件] [redacted]');
    expect(sharePrevBody.previews[0]?.userText).not.toContain('/Users/secret/private-3.txt');

    const shareJump = await shareApp.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}/events?compact=timeline&aroundTurn=turn-t_3&radiusTurns=1`
    });
    expect(shareJump.statusCode).toBe(200);
    expect(shareJump.body).toContain('[文件] [redacted]');
    expect(shareJump.body).not.toContain('/Users/secret/private-3.txt');
  });

  it('redacts host file paths per chunk before merging assistant segments on share requests (MF-1)', async () => {
    const repos = createRepositories(':memory:');
    reposToClose.push(repos);

    const sessionId = 'ses_share_chunk_redact';
    const now = new Date().toISOString();
    await repos.sessions.save({
      id: sessionId,
      agentId: 'codex',
      state: 'completed',
      cwd: '/tmp/secret-workspace',
      permissionMode: 'full-trust',
      runId: 'run_share_chunk',
      createdAt: now,
      updatedAt: now
    });

    await repos.events.append({
      id: 'e1',
      sessionId,
      sequence: 1,
      type: 'text',
      timestamp: now,
      data: { role: 'user', taskId: 't_redact', text: 'Inspect this file' }
    });
    // 两段相邻的无换行 assistant 片段：先拼再脱敏会让第二片行首 `^\[文件\]` 失效并泄漏宿主机路径
    await repos.events.append({
      id: 'e2',
      sessionId,
      sequence: 2,
      type: 'text',
      timestamp: now,
      data: { role: 'assistant', text: 'See context: ' }
    });
    await repos.events.append({
      id: 'e3',
      sessionId,
      sequence: 3,
      type: 'text',
      timestamp: now,
      data: { role: 'assistant', text: '[文件] /Users/secret/leaked-path.pdf\nSummary done.' }
    });

    const runtime = {
      getSession: (id: string) => repos.sessions.get(id),
      getCompactedEvents: (id: string, after = 0, opts?: any) => repos.events.listCompacted(id, after, opts),
      getCompactedTimelineEvents: (id: string, after = 0, opts?: any) => repos.events.listCompactedTimeline!(id, after, opts),
      getTimelineEventsPage: (id: string, opts: any, transformOpts?: any) => repos.events.listTimelinePage!(id, opts, transformOpts),
      getTurnsIndex: (id: string) => repos.events.listTurnsIndex!(id),
      getTurnsPreview: (id: string, turnIds: string[], opts?: any) => repos.events.getTurnsPreview!(id, turnIds, opts),
      getTurnEvents: (id: string, range: any) => repos.events.listCompactedRange(id, range),
      getTurns: (id: string) => repos.events.listTurns(id),
      getRecentEvents: (id: string, limit: number, before?: number) => repos.events.listRecent(id, limit, before),
      getEventPage: (id: string, after: number, limit: number) => repos.events.listPage(id, { after, limit }),
      maxEventSequence: (id: string) => repos.events.maxSequence(id)
    } as any;

    const shareApp = await buildApp(runtime, { lark: { env: {} } });
    shareApp.addHook('preHandler', async request => {
      (request as unknown as { webClaim?: { kind: string; sessionId: string } }).webClaim = { kind: 'session', sessionId };
    });
    apps.push(shareApp);

    const timelinePageRes = await shareApp.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}/events?compact=timeline&tailTurns=5`
    });
    expect(timelinePageRes.statusCode).toBe(200);
    expect(timelinePageRes.body).toContain('[文件] [redacted]');
    expect(timelinePageRes.body).not.toContain('/Users/secret/leaked-path.pdf');

    const aroundRes = await shareApp.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}/events?compact=timeline&aroundTurn=turn-t_redact&radiusTurns=1`
    });
    expect(aroundRes.statusCode).toBe(200);
    expect(aroundRes.body).toContain('[文件] [redacted]');
    expect(aroundRes.body).not.toContain('/Users/secret/leaked-path.pdf');

    const incRes = await shareApp.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}/events?compact=timeline&after=0`
    });
    expect(incRes.statusCode).toBe(200);
    expect(incRes.body).toContain('[文件] [redacted]');
    expect(incRes.body).not.toContain('/Users/secret/leaked-path.pdf');

    const previewRes = await shareApp.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}/turns-preview?turnIds=turn-t_redact`
    });
    expect(previewRes.statusCode).toBe(200);
    const previewBody = previewRes.json() as { previews: Array<{ assistantText: string }> };
    expect(previewBody.previews[0]?.assistantText).toContain('[文件] [redacted]');
    expect(previewBody.previews[0]?.assistantText).not.toContain('/Users/secret/leaked-path.pdf');

    const turnEventsRes = await shareApp.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}/turns/t_redact/events`
    });
    expect(turnEventsRes.statusCode).toBe(200);
    expect(turnEventsRes.body).toContain('[文件] [redacted]');
    expect(turnEventsRes.body).not.toContain('/Users/secret/leaked-path.pdf');
  });
});
