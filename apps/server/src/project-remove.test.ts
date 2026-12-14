import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import { RuntimeError } from '@agent-dock/agent-dock-shared';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import { buildApp } from './app.js';

const apps: Array<{ close(): Promise<unknown> }> = [];
const reposList: Array<ReturnType<typeof createRepositories>> = [];
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map(app => app.close()));
  for (const repos of reposList.splice(0)) repos.close();
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function makeTempProjectDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'agentdock-project-remove-'));
  tempDirs.push(dir);
  return realpath(dir);
}

describe('DELETE /api/projects', () => {
  it('removes an empty project without touching local directory on disk', async () => {
    const cwd = await makeTempProjectDir();
    const repos = createRepositories(':memory:');
    reposList.push(repos);
    const runtime = new AgentDockRuntime(repos);
    await runtime.registerProject(cwd);

    const app = await buildApp(runtime);
    apps.push(app);

    const res = await app.inject({ method: 'DELETE', url: '/api/projects', payload: { cwd } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ removed: true, cwd, archivedSessions: [] });
    expect(await runtime.listProjects()).toEqual([]);
    expect(existsSync(cwd)).toBe(true);
  });

  it('removes a project even when its directory was already deleted from disk (including trailing slash)', async () => {
    const cwd = await makeTempProjectDir();
    const repos = createRepositories(':memory:');
    reposList.push(repos);
    const runtime = new AgentDockRuntime(repos);
    await runtime.registerProject(cwd);
    await rm(cwd, { recursive: true, force: true });

    const app = await buildApp(runtime);
    apps.push(app);

    const res = await app.inject({ method: 'DELETE', url: '/api/projects', payload: { cwd: `${cwd}/` } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ removed: true, cwd, archivedSessions: [] });
    expect(await runtime.listProjects()).toEqual([]);
  });

  it('rejects with 409 when active sessions exist unless archiveSessions is true', async () => {
    const cwd = await makeTempProjectDir();
    const repos = createRepositories(':memory:');
    reposList.push(repos);
    const runtime = new AgentDockRuntime(repos);
    await runtime.registerProject(cwd);
    const stamp = '2026-12-14T10:00:00.000Z';
    await repos.sessions.save({
      id: 'ses_active_1',
      agentId: 'codex',
      state: 'idle',
      cwd,
      runId: 'run_1',
      createdAt: stamp,
      updatedAt: stamp
    });
    await repos.sessions.save({
      id: 'ses_active_2',
      agentId: 'claude',
      state: 'stopped',
      cwd,
      runId: 'run_2',
      createdAt: stamp,
      updatedAt: stamp
    });

    const app = await buildApp(runtime);
    apps.push(app);

    const blocked = await app.inject({ method: 'DELETE', url: '/api/projects', payload: { cwd } });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.code).toBe('PROJECT_HAS_ACTIVE_SESSIONS');
    expect(await runtime.listProjects()).toHaveLength(1);
    expect((await repos.sessions.get('ses_active_1'))?.archivedAt).toBeNull();

    const confirmed = await app.inject({
      method: 'DELETE',
      url: '/api/projects',
      payload: { cwd, archiveSessions: true }
    });
    expect(confirmed.statusCode).toBe(200);
    const body = confirmed.json() as { removed: boolean; cwd: string; archivedSessions: Array<{ id: string; archivedAt?: string | null }> };
    expect(body.removed).toBe(true);
    expect(body.cwd).toBe(cwd);
    expect(body.archivedSessions.map(s => s.id).sort()).toEqual(['ses_active_1', 'ses_active_2']);
    expect(body.archivedSessions.every(s => Boolean(s.archivedAt))).toBe(true);
    expect(await runtime.listProjects()).toEqual([]);
    expect((await repos.sessions.get('ses_active_1'))?.archivedAt).toBeTruthy();
    expect((await repos.sessions.get('ses_active_2'))?.archivedAt).toBeTruthy();
  });

  it('aborts cleanly before archiving any session when assistant rejects a protected main session', async () => {
    const cwd = await makeTempProjectDir();
    const repos = createRepositories(':memory:');
    reposList.push(repos);
    const runtime = new AgentDockRuntime(repos);
    await runtime.registerProject(cwd);
    const stamp = '2026-12-14T10:00:00.000Z';
    await repos.sessions.save({
      id: 'ses_normal',
      agentId: 'codex',
      state: 'idle',
      cwd,
      runId: 'run_1',
      createdAt: stamp,
      updatedAt: stamp
    });
    await repos.sessions.save({
      id: 'ses_main',
      agentId: 'claude',
      state: 'idle',
      cwd,
      runId: 'run_2',
      createdAt: stamp,
      updatedAt: stamp
    });

    const assertSessionArchivable = vi.fn(async (id: string) => {
      if (id === 'ses_main') {
        throw new RuntimeError('MAIN_SESSION_CANNOT_ARCHIVE', '当前主会话不能直接归档', 409);
      }
    });
    const app = await buildApp(runtime, { assistant: { assertSessionArchivable } as any });
    apps.push(app);

    const res = await app.inject({
      method: 'DELETE',
      url: '/api/projects',
      payload: { cwd, archiveSessions: true }
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('MAIN_SESSION_CANNOT_ARCHIVE');
    // 预检先跑完，普通会话也不应该被提前归档，项目也仍在列表里。
    expect((await repos.sessions.get('ses_normal'))?.archivedAt).toBeNull();
    expect((await repos.sessions.get('ses_main'))?.archivedAt).toBeNull();
    expect(await runtime.listProjects()).toHaveLength(1);
  });

  it('validates payload and returns 404 for unknown project', async () => {
    const repos = createRepositories(':memory:');
    reposList.push(repos);
    const runtime = new AgentDockRuntime(repos);
    const app = await buildApp(runtime);
    apps.push(app);

    const missingCwd = await app.inject({ method: 'DELETE', url: '/api/projects', payload: {} });
    expect(missingCwd.statusCode).toBe(400);
    expect(missingCwd.json().error.code).toBe('PROJECT_PATH_REQUIRED');

    const badFlag = await app.inject({
      method: 'DELETE',
      url: '/api/projects',
      payload: { cwd: '/tmp/nope', archiveSessions: 'yes' }
    });
    expect(badFlag.statusCode).toBe(400);
    expect(badFlag.json().error.code).toBe('INVALID_ARCHIVE_SESSIONS');

    const notFound = await app.inject({
      method: 'DELETE',
      url: '/api/projects',
      payload: { cwd: '/tmp/nonexistent-project-xyz' }
    });
    expect(notFound.statusCode).toBe(404);
    expect(notFound.json().error.code).toBe('PROJECT_NOT_FOUND');
  });
});
