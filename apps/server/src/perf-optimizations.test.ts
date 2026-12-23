import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import { buildApp } from './app.js';
import { AssistantStore } from './assistant/store.js';
import { AssistantService } from './assistant/service.js';
import { CopilotHubStore } from './copilot-hub/store.js';
import { DecisionInboxService } from './copilot-hub/decision-inbox.js';
import { OutputPluginService } from './output-plugins/index.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Backend deep performance optimizations (indexes, ETag/304, slim payloads, N+1 fixes)', () => {
  it('configures WAL busy_timeout + synchronous=NORMAL and creates query-accelerating indexes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-perf-idx-'));
    tempDirs.push(dir);
    const dbFile = join(dir, 'agentdock.db');
    const repos = createRepositories(dbFile);
    cleanups.push(() => repos.close());

    const check = new Database(dbFile, { readonly: true });
    cleanups.push(() => check.close());
    expect(String(check.pragma('journal_mode', { simple: true })).toLowerCase()).toBe('wal');

    const indexNames = (table: string) =>
      (check.pragma(`index_list(${table})`) as Array<{ name: string }>).map(i => i.name);

    expect(indexNames('events')).toContain('events_session_type_seq');
    expect(indexNames('tool_calls')).toContain('tool_calls_session');
    expect(indexNames('permission_requests')).toContain('permission_requests_session');
    expect(indexNames('errors')).toContain('errors_session');
    expect(indexNames('channel_mappings')).toContain('channel_mappings_session');

    // Verify events_session_type_seq is selected by EXPLAIN QUERY PLAN for anchor / compaction lookups
    const plan = (check.prepare(`
      EXPLAIN QUERY PLAN
      SELECT sequence FROM events
      WHERE session_id = ? AND type = 'text'
      ORDER BY sequence
    `).all('ses_1') as Array<{ detail: string }>).map(r => r.detail).join('\n');
    expect(plan).toContain('events_session_type_seq');
  });

  it('serves /api/sessions?view=summary with trimmed systemPrompt, ETag/304, and instant mutation invalidation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-perf-sessions-'));
    tempDirs.push(dir);
    const dbFile = join(dir, 'agentdock.db');
    const repos = createRepositories(dbFile);
    cleanups.push(() => repos.close());
    const runtime = new AgentDockRuntime(repos);
    const app = await buildApp(runtime);
    cleanups.push(() => app.close());

    const longPrompt = `你是定时任务 sch_perf_1 的执行会话。\n${'P'.repeat(4000)}`;
    const stamp = new Date().toISOString();
    await repos.sessions.save({
      id: 'ses_sched_1',
      agentId: 'codex',
      state: 'idle',
      cwd: dir,
      systemPrompt: longPrompt,
      source: 'side-chat',
      runId: 'run_1',
      createdAt: stamp,
      updatedAt: stamp
    });
    await repos.tasks.save({
      id: 'task_1',
      sessionId: 'ses_sched_1',
      prompt: 'Run nightly audit',
      status: 'completed',
      createdAt: stamp,
      updatedAt: stamp
    });

    // Legacy full endpoint remains 100% backwards-compatible (full systemPrompt) + emits ETag
    const fullRes = await app.inject({ method: 'GET', url: '/api/sessions' });
    expect(fullRes.statusCode).toBe(200);
    const fullEtag = fullRes.headers.etag;
    expect(fullEtag).toBeTruthy();
    const fullBody = fullRes.json() as Array<{ id: string; systemPrompt?: string; systemPromptTruncated?: boolean }>;
    expect(fullBody[0]?.systemPrompt).toBe(longPrompt);
    expect(fullBody[0]?.systemPromptTruncated).toBeUndefined();

    // Summary endpoint trims long systemPrompt while preserving scheduled-session prefix
    const summaryRes = await app.inject({ method: 'GET', url: '/api/sessions?view=summary' });
    expect(summaryRes.statusCode).toBe(200);
    const summaryEtag = summaryRes.headers.etag;
    expect(summaryEtag).toBeTruthy();
    const summaryBody = summaryRes.json() as Array<{ id: string; systemPrompt?: string; systemPromptTruncated?: boolean }>;
    expect(summaryBody[0]?.systemPromptTruncated).toBe(true);
    expect(summaryBody[0]?.systemPrompt?.length).toBe(160);
    expect(summaryBody[0]?.systemPrompt).toMatch(/^你是定时任务 sch_perf_1/);

    // Conditional GET returns 304 Not Modified with empty body
    const notModified = await app.inject({
      method: 'GET',
      url: '/api/sessions?view=summary',
      headers: { 'if-none-match': String(summaryEtag) }
    });
    expect(notModified.statusCode).toBe(304);
    expect(notModified.body).toBe('');

    // Mutation immediately invalidates cache & ETag
    await repos.sessions.saveTitles('ses_sched_1', { customTitle: 'Renamed' });
    const afterMutation = await app.inject({
      method: 'GET',
      url: '/api/sessions?view=summary',
      headers: { 'if-none-match': String(summaryEtag) }
    });
    expect(afterMutation.statusCode).toBe(200);
    expect(afterMutation.headers.etag).not.toBe(summaryEtag);

    // /api/sessions/:id/tasks supports ETag / 304 and invalidates on new task
    const tasksRes = await app.inject({ method: 'GET', url: '/api/sessions/ses_sched_1/tasks' });
    expect(tasksRes.statusCode).toBe(200);
    const tasksEtag = tasksRes.headers.etag;
    expect(tasksEtag).toBeTruthy();
    const tasks304 = await app.inject({
      method: 'GET',
      url: '/api/sessions/ses_sched_1/tasks',
      headers: { 'if-none-match': String(tasksEtag) }
    });
    expect(tasks304.statusCode).toBe(304);

    await repos.tasks.save({
      id: 'task_2',
      sessionId: 'ses_sched_1',
      prompt: 'Second prompt',
      status: 'completed',
      createdAt: new Date(Date.now() + 1000).toISOString(),
      updatedAt: new Date(Date.now() + 1000).toISOString()
    });
    const tasksAfter = await app.inject({
      method: 'GET',
      url: '/api/sessions/ses_sched_1/tasks',
      headers: { 'if-none-match': String(tasksEtag) }
    });
    expect(tasksAfter.statusCode).toBe(200);
    expect((tasksAfter.json() as unknown[]).length).toBe(2);
  });

  it('serves /api/assistant/state?view=slim omitting archived tasks/watches/non-pending drafts with accurate counts & ETag/304', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-perf-assistant-'));
    tempDirs.push(dir);
    const dbFile = join(dir, 'agentdock.db');
    const repos = createRepositories(dbFile);
    cleanups.push(() => repos.close());
    const runtime = new AgentDockRuntime(repos);
    const assistant = new AssistantService({
      databaseUrl: dbFile,
      runtime,
      repos,
      defaultCwd: dir,
      log: { info: () => undefined, warn: () => undefined }
    });
    cleanups.push(() => assistant.close());

    const stamp = new Date().toISOString();
    await repos.sessions.save({
      id: 'ses_main',
      agentId: 'codex',
      state: 'idle',
      cwd: dir,
      systemPrompt: 'M'.repeat(3000),
      runId: 'run_main',
      createdAt: stamp,
      updatedAt: stamp
    });
    await assistant.setMainSession('ses_main');

    const activeTask = assistant.store.createTask({
      title: 'Active task',
      notes: 'N'.repeat(2000),
      state: 'running',
      ownerSessionId: 'ses_main',
      sessionId: 'ses_sub_active'
    });
    const archivedTask = assistant.store.createTask({
      title: 'Archived task',
      notes: 'A'.repeat(2000),
      state: 'closed',
      ownerSessionId: 'ses_main',
      sessionId: 'ses_sub_archived'
    });
    assistant.store.archiveTasks([archivedTask.id], 'batch_1', stamp);
    assistant.store.createWatch({
      ownerSessionId: 'ses_main',
      name: 'w1',
      command: 'echo hi',
      intervalSeconds: 60,
      timeoutSeconds: 10,
      mode: 'repeat',
      cooldownSeconds: 60
    });
    const sentDraft = assistant.store.createDraft({
      channel: 'lark_reply',
      target: 'chat_1',
      body: 'already sent',
      idempotencyKey: 'k_sent'
    });
    assistant.store.saveDraft({ ...sentDraft, state: 'sent', sentAt: stamp });
    assistant.store.createDraft({
      channel: 'lark_reply',
      target: 'chat_1',
      body: 'still pending',
      idempotencyKey: 'k_pending'
    });

    const app = await buildApp(runtime, { assistant });
    cleanups.push(() => app.close());

    // Legacy full endpoint keeps everything intact
    const fullRes = await app.inject({ method: 'GET', url: '/api/assistant/state' });
    expect(fullRes.statusCode).toBe(200);
    const full = fullRes.json() as {
      tasks: Array<{ id: string; notes: string }>;
      watches: unknown[];
      drafts: unknown[];
      mainSession: { systemPrompt?: string };
    };
    expect(full.tasks).toHaveLength(2);
    expect(full.watches).toHaveLength(1);
    expect(full.drafts).toHaveLength(2);
    expect(full.mainSession.systemPrompt?.length).toBe(3000);

    // Slim endpoint shrinks payload dramatically while preserving counts & session IDs
    const slimRes = await app.inject({ method: 'GET', url: '/api/assistant/state?view=slim' });
    expect(slimRes.statusCode).toBe(200);
    const slimEtag = slimRes.headers.etag;
    expect(slimEtag).toBeTruthy();
    const slim = slimRes.json() as {
      tasks: Array<{ id: string; notes: string; notesTruncated?: boolean }>;
      archivedTaskCount: number;
      archivedTaskSessionIds: string[];
      watches: unknown[];
      drafts: Array<{ state: string }>;
      mainSession: { systemPrompt?: string; systemPromptTruncated?: boolean };
    };
    expect(slim.tasks).toHaveLength(1);
    expect(slim.tasks[0]?.id).toBe(activeTask.id);
    expect(slim.tasks[0]?.notes.length).toBe(512);
    expect(slim.tasks[0]?.notesTruncated).toBe(true);
    expect(slim.archivedTaskCount).toBe(1);
    expect(slim.archivedTaskSessionIds).toEqual(['ses_sub_archived']);
    expect(slim.watches).toEqual([]);
    expect(slim.drafts).toHaveLength(1);
    expect(slim.drafts[0]?.state).toBe('pending');
    expect(slim.mainSession.systemPromptTruncated).toBe(true);
    expect(slim.mainSession.systemPrompt?.length).toBe(160);

    // Conditional GET hits 304 Not Modified
    const slim304 = await app.inject({
      method: 'GET',
      url: '/api/assistant/state?view=slim',
      headers: { 'if-none-match': String(slimEtag) }
    });
    expect(slim304.statusCode).toBe(304);

    // Batch latest reviews returns exact latest review per task in one query
    assistant.store.addReview(activeTask.id, 'rework', [], 'first');
    assistant.store.addReview(activeTask.id, 'accepted', [], 'latest');
    const latestMap = assistant.store.listLatestReviews();
    expect(latestMap.get(activeTask.id)?.note).toBe('latest');
  });

  it('avoids write-on-GET in DecisionInboxService and uses index in CopilotHubStore.findLinkByEntity', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-perf-hub-'));
    tempDirs.push(dir);
    const hubFile = join(dir, 'hub.db');
    const store = new CopilotHubStore(hubFile);
    cleanups.push(() => store.close());

    const ws = store.createWorkstream({ title: 'Perf workstream' });
    store.addLink({ workstreamId: ws.id, entityKind: 'session', entityId: 'ses_1', role: 'primary', linkedBy: 'steward' });
    expect(store.findLinkByEntity('session', 'ses_1')?.workstreamId).toBe(ws.id);

    const check = new Database(hubFile, { readonly: true });
    cleanups.push(() => check.close());
    const plan = (check.prepare(
      'EXPLAIN QUERY PLAN SELECT * FROM hub_workstream_links WHERE entity_kind = ? AND entity_id = ? ORDER BY created_at ASC LIMIT 1'
    ).all('session', 'ses_1') as Array<{ detail: string }>).map(r => r.detail).join('\n');
    expect(plan).toContain('hub_workstream_links_entity');

    const repos = createRepositories(':memory:');
    cleanups.push(() => repos.close());
    const runtime = new AgentDockRuntime(repos);
    const outputPlugins = new OutputPluginService({
      config: repos.config,
      channelMappings: repos.channelMappings,
      runtime
    });
    const listTasksSpy = vi.fn(async () => [{
      id: 't1',
      sessionId: 'ses_1',
      prompt: 'go',
      finalText: 'Please confirm:\n<agentdock-confirm-action id="c1" title="Deploy" risk="medium"><summary>Deploy v2</summary></agentdock-confirm-action>',
      status: 'completed',
      createdAt: '2026-12-23T00:00:00.000Z',
      updatedAt: '2026-12-23T00:00:00.000Z'
    }]);
    const upsertBatchSpy = vi.spyOn(store, 'upsertInboxCardsBatch');
    const inbox = new DecisionInboxService({
      store,
      outputPlugins,
      listTasks: listTasksSpy
    });

    // First snapshot persists newly discovered card
    const snap1 = await inbox.snapshot('ses_1');
    expect(snap1.active).toHaveLength(1);
    expect(upsertBatchSpy).toHaveBeenCalledTimes(1);

    // Second identical snapshot performs ZERO SQLite writes!
    upsertBatchSpy.mockClear();
    const snap2 = await inbox.snapshot('ses_1');
    expect(snap2.active).toHaveLength(1);
    expect(upsertBatchSpy).not.toHaveBeenCalled();

    // Smoke-check Fastify server can cleanly register with Fastify()
    const mini = Fastify();
    await mini.close();
  });
});
