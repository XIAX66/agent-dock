import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('node:os', async importOriginal => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    // 隔离用户主目录，防止 buildApp 启动清理触及开发者真实的 ~/.agentdock/uploads。
    homedir: vi.fn(() => actual.homedir())
  };
});

import { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import { RuntimeError } from '@agent-dock/agent-dock-shared';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import { buildApp } from './app.js';

const apps: Array<{ close(): Promise<unknown> }> = [];
const reposList: Array<ReturnType<typeof createRepositories>> = [];
const tempDirs: string[] = [];

beforeEach(async () => {
  const isolatedHome = await mkdtemp(join(tmpdir(), 'agentdock-project-remove-home-'));
  tempDirs.push(isolatedHome);
  vi.mocked(homedir).mockReturnValue(isolatedHome);
});

afterEach(async () => {
  await Promise.all(apps.splice(0).map(app => app.close()));
  for (const repos of reposList.splice(0)) repos.close();
  vi.mocked(homedir).mockReset();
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

  it('preserves trailing whitespace in cwd so it never redirects deletion to another project', async () => {
    const parent = await makeTempProjectDir();
    const plainDir = join(parent, 'workspace');
    const spacedDir = join(parent, 'workspace ');
    await mkdir(plainDir);
    await mkdir(spacedDir);
    const plainCwd = await realpath(plainDir);
    const spacedCwd = await realpath(spacedDir);

    const repos = createRepositories(':memory:');
    reposList.push(repos);
    const runtime = new AgentDockRuntime(repos);
    await runtime.registerProject(plainCwd);
    await repos.projects.save({
      id: `local:${spacedCwd}`,
      machineId: 'local',
      name: 'workspace ',
      cwd: spacedCwd,
      pinnedAt: null,
      createdAt: '2026-12-14T10:00:00.000Z',
      updatedAt: '2026-12-14T10:00:00.000Z'
    });
    await repos.sessions.save({
      id: 'ses_plain',
      agentId: 'codex',
      state: 'idle',
      cwd: plainCwd,
      runId: 'run_plain',
      createdAt: '2026-12-14T10:00:00.000Z',
      updatedAt: '2026-12-14T10:00:00.000Z'
    });

    const app = await buildApp(runtime);
    apps.push(app);

    const res = await app.inject({
      method: 'DELETE',
      url: '/api/projects',
      payload: { cwd: spacedCwd, archiveSessions: true }
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ removed: true, cwd: spacedCwd, archivedSessions: [] });
    // 未带末尾空格的同名项目及其会话必须毫发无损。
    expect((await runtime.listProjects()).map(p => p.cwd)).toEqual([plainCwd]);
    expect((await repos.sessions.get('ses_plain'))?.archivedAt).toBeNull();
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

  it('re-checks main-session protection before committing each archive during bulk removal', async () => {
    const cwd = await makeTempProjectDir();
    const repos = createRepositories(':memory:');
    reposList.push(repos);
    const runtime = new AgentDockRuntime(repos);
    await runtime.registerProject(cwd);
    const stamp = '2026-12-14T10:00:00.000Z';
    await repos.sessions.save({
      id: 'ses_a',
      agentId: 'codex',
      state: 'idle',
      cwd,
      runId: 'run_a',
      createdAt: stamp,
      updatedAt: stamp
    });
    await repos.sessions.save({
      id: 'ses_b',
      agentId: 'claude',
      state: 'idle',
      cwd,
      runId: 'run_b',
      createdAt: stamp,
      updatedAt: stamp
    });

    let promotedMainId: string | undefined;
    const origStop = runtime.stop.bind(runtime);
    vi.spyOn(runtime, 'stop').mockImplementation(async (id: string) => {
      await origStop(id);
      // 模拟在等待 ses_a 停止期间，另一个控制台把 ses_b 设为了当前主会话。
      if (id === 'ses_a') promotedMainId = 'ses_b';
    });
    const assertSessionArchivable = vi.fn(async (id: string) => {
      if (id === promotedMainId) {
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
    expect(res.json().error.message).toContain('此前已归档 1 个会话');
    // ses_b 成为主会话后绝不能被归档，项目登记也不能被删。
    expect((await repos.sessions.get('ses_b'))?.archivedAt).toBeNull();
    expect(await runtime.listProjects()).toHaveLength(1);
  });

  it('aborts deleting project registration if a concurrent active session appears during removal', async () => {
    const cwd = await makeTempProjectDir();
    const repos = createRepositories(':memory:');
    reposList.push(repos);
    const runtime = new AgentDockRuntime(repos);
    await runtime.registerProject(cwd);
    const stamp = '2026-12-14T10:00:00.000Z';
    await repos.sessions.save({
      id: 'ses_old',
      agentId: 'codex',
      state: 'idle',
      cwd,
      runId: 'run_old',
      createdAt: stamp,
      updatedAt: stamp
    });

    const origStop = runtime.stop.bind(runtime);
    vi.spyOn(runtime, 'stop').mockImplementation(async (id: string) => {
      await origStop(id);
      if (id === 'ses_old') {
        await repos.sessions.save({
          id: 'ses_concurrent_new',
          agentId: 'claude',
          state: 'idle',
          cwd,
          runId: 'run_new',
          createdAt: '2026-12-14T10:01:00.000Z',
          updatedAt: '2026-12-14T10:01:00.000Z'
        });
      }
    });

    const app = await buildApp(runtime);
    apps.push(app);

    const res = await app.inject({
      method: 'DELETE',
      url: '/api/projects',
      payload: { cwd, archiveSessions: true }
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('PROJECT_HAS_ACTIVE_SESSIONS');
    expect((await repos.sessions.get('ses_concurrent_new'))?.archivedAt).toBeNull();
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
