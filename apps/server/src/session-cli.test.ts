import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import { ASSISTANT_REPLY_ORIGIN, type Session } from '@agent-dock/agent-dock-shared';
import { AssistantStore } from './assistant/store.js';
import { writeState } from './daemon/daemon.js';
import { resolveDatabasePath, runSessionCancel, runSessionInterrupt, runSessionList, runSessionPeers, runSessionSend, sessionPeerIds } from './session-cli.js';

const now = '2026-09-23T00:00:00.000Z';
const session = (id: string, source?: string, sourceId?: string): Session => ({
  id, agentId: 'codex', state: 'idle', cwd: '/tmp/project', runId: `run_${id}`, createdAt: now, updatedAt: now,
  ...(source ? { source } : {}), ...(sourceId ? { sourceId } : {})
});

describe('session peers', () => {
  const sessions = [session('main'), session('side-a', 'side-chat', 'main'), session('side-b', 'side-chat', 'main'), session('other')];

  it('finds both directions and excludes unrelated sessions', () => {
    expect(sessionPeerIds(sessions, 'main')).toEqual(['side-a', 'side-b']);
    expect(sessionPeerIds(sessions, 'side-a')).toEqual(['main']);
    expect(sessionPeerIds(sessions, 'other')).toEqual([]);
  });

  it('ignores orphaned and self-referential side chats', () => {
    expect(sessionPeerIds([session('orphan', 'side-chat', 'missing')], 'orphan')).toEqual([]);
    expect(sessionPeerIds([session('self', 'side-chat', 'self')], 'self')).toEqual([]);
  });
});

describe('database resolution', () => {
  it('follows the database the daemon recorded, so --database daemons (dev sandbox) are found', () => {
    const root = mkdtempSync(join(tmpdir(), 'agentdock-db-resolve-'));
    const saved = process.env.AGENTDOCK_DATABASE_URL;
    const savedDaemonDir = process.env.AGENTDOCK_DAEMON_DIR;
    delete process.env.AGENTDOCK_DATABASE_URL;
    delete process.env.AGENTDOCK_DAEMON_DIR;
    try {
      const daemonDir = join(root, '.agentdock', 'daemon');
      writeState(daemonDir, { pid: process.pid, ready: true, startedAt: now, cwd: root, database: '/elsewhere/sandbox.db' });
      expect(resolveDatabasePath(undefined, root)).toBe('/elsewhere/sandbox.db');
      // 旧状态文件没有 database 字段：退回默认布局。
      writeState(daemonDir, { pid: process.pid, ready: true, startedAt: now, cwd: root });
      expect(resolveDatabasePath(undefined, root)).toBe(join(root, '.agentdock', 'agentdock.db'));
      expect(resolveDatabasePath('custom.db', root)).toBe(join(root, 'custom.db'));
    } finally {
      if (saved === undefined) delete process.env.AGENTDOCK_DATABASE_URL; else process.env.AGENTDOCK_DATABASE_URL = saved;
      if (savedDaemonDir === undefined) delete process.env.AGENTDOCK_DAEMON_DIR; else process.env.AGENTDOCK_DAEMON_DIR = savedDaemonDir;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('session control CLI', () => {
  const temporary: string[] = [];
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'agentdock-session-cli-')); temporary.push(root);
    const database = join(root, 'agentdock.db');
    const daemonDir = join(root, 'daemon');
    const repos = createRepositories(database);
    await Promise.all([repos.sessions.save(session('main')), repos.sessions.save(session('side', 'side-chat', 'main')), repos.sessions.save(session('other'))]);
    repos.close();
    const requests: Array<{ method: string; path: string; body: unknown }> = [];
    const server = createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request) body += chunk;
      requests.push({ method: request.method ?? '', path: request.url ?? '', body: body ? JSON.parse(body) : undefined });
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ task: { id: 'task_1', status: 'queued' } }));
    });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    writeState(daemonDir, { pid: process.pid, ready: true, startedAt: now, cwd: root, database, address: `http://127.0.0.1:${address.port}` });
    return { database, daemonDir, requests };
  }

  it('lists linked peers from either session', async () => {
    const { database } = await fixture();
    expect(await runSessionPeers('main', { database })).toContain('side');
    expect(await runSessionPeers('side', { database })).toContain('main');
    expect(await runSessionPeers('other', { database })).toContain('没有关联');
  });

  it('uses daemon APIs for queue send, interrupt send, active interrupt and queued cancel', async () => {
    const { daemonDir, requests } = await fixture();
    const options = { from: 'main', daemonDir };
    expect(JSON.parse(await runSessionSend('side', '你好', options))).toMatchObject({ ok: true, from: 'main', to: 'side', task: { id: 'task_1' } });
    await runSessionSend('side', '现在处理', { ...options, mode: 'interrupt' });
    await runSessionInterrupt('side', options);
    await runSessionCancel('side', 'task_queued', options);
    expect(requests).toEqual([
      { method: 'POST', path: '/api/sessions/side/send', body: { prompt: '你好', mode: 'queue', origin: 'cli' } },
      { method: 'POST', path: '/api/sessions/side/send', body: { prompt: '现在处理', mode: 'interrupt', origin: 'cli' } },
      { method: 'POST', path: '/api/sessions/side/interrupt', body: undefined },
      { method: 'DELETE', path: '/api/sessions/side/queue/task_queued', body: undefined }
    ]);
  });

  it('rejects unrelated targets before any API call', async () => {
    const { daemonDir, requests } = await fixture();
    await expect(runSessionSend('other', '误发', { from: 'main', daemonDir })).rejects.toThrow('不是当前会话的主副会话');
    expect(requests).toEqual([]);
  });

  it('lists unadopted/adopted sessions with metadata and allows main session control over adopted ordinary sessions', async () => {
    const { database, daemonDir, requests } = await fixture();
    const repos = createRepositories(database);
    await repos.config.set('assistant.main', 'main');
    await repos.sessions.save(session('lark_normal', 'lark', 'cli_a:oc_1:group:chat'));
    await repos.sessions.saveTitles('lark_normal', { customTitle: '飞书值班群', updatedAt: now });
    await repos.sessions.save({ ...session('archived_one'), archivedAt: now });
    await repos.sessions.save(session('avatar_internal', 'lark-avatar'));
    repos.close();

    const store = new AssistantStore(`${database}.assistant.db`);
    const adoptedTask = store.createTask({
      title: '接管普通会话',
      sessionId: 'other',
      state: 'review',
      adopted: true
    });
    store.close();

    // --unadopted 仅返回可纳编的普通会话（排除主会话、已纳编、已归档、内部会话）
    const unadoptedJson = JSON.parse(await runSessionList({ database, unadopted: true, json: true })) as Array<{ id: string; adoptable: boolean; adopted: boolean; title?: string }>;
    expect(unadoptedJson.map(item => item.id).sort()).toEqual(['lark_normal', 'side']);
    expect(unadoptedJson.find(item => item.id === 'lark_normal')).toMatchObject({
      title: '飞书值班群',
      adoptable: true,
      adopted: false
    });

    // --adopted 返回已纳编会话并带 taskId / taskState / reopenable
    const adoptedJson = JSON.parse(await runSessionList({ database, adopted: true, json: true })) as Array<{ id: string; adopted: boolean; taskId: string | null; taskState: string | null; adoptable: boolean; reopenable: boolean }>;
    expect(adoptedJson).toHaveLength(1);
    expect(adoptedJson[0]).toMatchObject({
      id: 'other',
      adopted: true,
      taskId: adoptedTask.id,
      taskState: 'review',
      adoptable: false,
      reopenable: false
    });

    // 文本模式也呈现主会话、已纳编标记与标题
    const textOut = await runSessionList({ database });
    expect(textOut).toContain('[主会话]');
    expect(textOut).toContain(`[已纳编 task=${adoptedTask.id}/review]`);
    expect(textOut).toContain('title=飞书值班群');

    // 主会话与已接管的普通会话互通，且发送自动标 origin=assistant_reply
    expect(await runSessionPeers('main', { database })).toContain('other');
    expect(await runSessionPeers('other', { database })).toContain('main');
    await runSessionSend('other', '小猫接手继续推进', { from: 'main', daemonDir });
    expect(requests).toEqual([
      { method: 'POST', path: '/api/sessions/other/send', body: { prompt: '小猫接手继续推进', mode: 'queue', origin: ASSISTANT_REPLY_ORIGIN } }
    ]);
  });
});
