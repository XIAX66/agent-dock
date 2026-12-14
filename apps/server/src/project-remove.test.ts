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
import { AssistantService } from './assistant/service.js';
import { ScheduleService } from './schedules/service.js';

const apps: Array<{ close(): Promise<unknown> }> = [];
const assistants: AssistantService[] = [];
const reposList: Array<ReturnType<typeof createRepositories>> = [];
const tempDirs: string[] = [];

beforeEach(async () => {
  const isolatedHome = await mkdtemp(join(tmpdir(), 'agentdock-project-remove-home-'));
  tempDirs.push(isolatedHome);
  vi.mocked(homedir).mockReturnValue(isolatedHome);
});

afterEach(async () => {
  await Promise.all(apps.splice(0).map(app => app.close()));
  await Promise.all(assistants.splice(0).map(assistant => assistant.close()));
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

  it('preserves trailing whitespace in cwd across repeated DELETE replays without touching adjacent project', async () => {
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
    await runtime.registerProject(spacedCwd);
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

    const first = await app.inject({
      method: 'DELETE',
      url: '/api/projects',
      payload: { cwd: spacedCwd, archiveSessions: true }
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ removed: true, cwd: spacedCwd, archivedSessions: [] });

    // 第二次重放同一请求（例如客户端超时重试）：此时 spacedCwd 已不在库中，落入 resolveProjectPath 兜底，
    // 必须返回 404 PROJECT_NOT_FOUND，绝不能把末尾空格裁掉去归档删除隔壁的 plainCwd。
    const replay = await app.inject({
      method: 'DELETE',
      url: '/api/projects',
      payload: { cwd: spacedCwd, archiveSessions: true }
    });
    expect(replay.statusCode).toBe(404);
    expect(replay.json().error.code).toBe('PROJECT_NOT_FOUND');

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

  it('mutually excludes in-flight archive and AssistantService.setMainSession in both directions', async () => {
    const cwd = await makeTempProjectDir();
    const repos = createRepositories(':memory:');
    reposList.push(repos);
    const runtime = new AgentDockRuntime(repos);
    const assistant = new AssistantService({ databaseUrl: ':memory:', runtime, repos });
    assistants.push(assistant);
    await assistant.initialize();
    await runtime.registerProject(cwd);
    const stamp = '2026-12-14T10:00:00.000Z';
    await repos.sessions.save({
      id: 'ses_target',
      agentId: 'codex',
      state: 'idle',
      cwd,
      runId: 'run_target',
      createdAt: stamp,
      updatedAt: stamp
    });

    // 方向 1：会话已进入 archive（正在等待 stop 完成）期间，setMainSession 必须立刻被 409 SESSION_ARCHIVING 拒绝。
    let releaseStop!: () => void;
    const stopGate = new Promise<void>(resolve => { releaseStop = resolve; });
    const origStop = runtime.stop.bind(runtime);
    const stopSpy = vi.spyOn(runtime, 'stop').mockImplementation(async (id: string) => {
      await stopGate;
      return origStop(id);
    });

    const app = await buildApp(runtime, { assistant });
    apps.push(app);

    const removePromise = app.inject({
      method: 'DELETE',
      url: '/api/projects',
      payload: { cwd, archiveSessions: true }
    });
    // 等待 archive 走到 stopGate
    await vi.waitFor(() => expect(runtime.isArchiving('ses_target')).toBe(true));

    await expect(assistant.setMainSession('ses_target')).rejects.toMatchObject({
      code: 'SESSION_ARCHIVING',
      statusCode: 409
    });
    expect(assistant.mainSessionId).toBeUndefined();

    releaseStop();
    const removedRes = await removePromise;
    expect(removedRes.statusCode).toBe(200);
    expect(runtime.isArchiving('ses_target')).toBe(false);
    stopSpy.mockRestore();

    // 方向 2：会话正在 setMainSession 落库期间，并发发起归档必须在 stop 之前就被 409 MAIN_SESSION_SWITCHING 拒绝。
    await runtime.registerProject(cwd);
    await repos.sessions.save({
      id: 'ses_switching',
      agentId: 'codex',
      state: 'idle',
      cwd,
      runId: 'run_sw',
      createdAt: stamp,
      updatedAt: stamp
    });
    let releaseConfigSet!: () => void;
    const configSetGate = new Promise<void>(resolve => { releaseConfigSet = resolve; });
    const origConfigSet = repos.config.set.bind(repos.config);
    vi.spyOn(repos.config, 'set').mockImplementation(async (key, value) => {
      await configSetGate;
      return origConfigSet(key, value);
    });
    const stopCheckSpy = vi.spyOn(runtime, 'stop');

    const setMainPromise = assistant.setMainSession('ses_switching', { lineage: false });
    await new Promise(resolve => setTimeout(resolve, 10));

    const blockedRemove = await app.inject({
      method: 'DELETE',
      url: '/api/projects',
      payload: { cwd, archiveSessions: true }
    });
    expect(blockedRemove.statusCode).toBe(409);
    expect(blockedRemove.json().error.code).toBe('MAIN_SESSION_SWITCHING');
    expect(stopCheckSpy).not.toHaveBeenCalled();

    releaseConfigSet();
    await setMainPromise;
    expect(assistant.mainSessionId).toBe('ses_switching');
    expect((await repos.sessions.get('ses_switching'))?.archivedAt).toBeNull();
  });

  it('does not disable a schedule whose target session was rebound while old source was archived', async () => {
    const cwd = await makeTempProjectDir();
    const repos = createRepositories(':memory:');
    reposList.push(repos);
    const runtime = new AgentDockRuntime(repos);
    const stamp = '2026-12-14T10:00:00.000Z';
    await repos.sessions.save({
      id: 'ses_old_source',
      agentId: 'codex',
      state: 'idle',
      cwd,
      runId: 'run_old',
      createdAt: stamp,
      updatedAt: stamp
    });
    await repos.sessions.save({
      id: 'ses_new_source',
      agentId: 'codex',
      state: 'idle',
      cwd,
      runId: 'run_new',
      createdAt: stamp,
      updatedAt: stamp
    });

    let nowDate = new Date('2026-12-14T10:00:00.000Z');
    const schedules = new ScheduleService(
      repos.schedules,
      repos.sessions,
      {
        getSession: async id => {
          // 模拟在已领取旧快照投递读取来源会话时，旧来源已被项目操作归档，且管理员已把任务换绑到 ses_new_source。
          if (id === 'ses_old_source') {
            const list = await repos.schedules.list();
            for (const item of list) {
              if (item.sessionId === 'ses_old_source') {
                await repos.schedules.save({ ...item, sessionId: 'ses_new_source' });
              }
            }
          }
          return repos.sessions.get(id);
        },
        getTasks: id => runtime.getTasks(id),
        start: input => runtime.start(input),
        dispatch: (id, prompt, mode, agentPrompt, riskPolicy, origin) =>
          runtime.dispatch(id, prompt, mode, agentPrompt, riskPolicy, origin),
        archive: id => runtime.archive(id)
      },
      { clock: () => nowDate }
    );

    const created = await schedules.create({
      name: '每日巡检',
      sessionId: 'ses_old_source',
      delivery: 'append',
      cron: '0 * * * *',
      timezone: 'UTC',
      prompt: '检查状态'
    });
    await runtime.archive('ses_old_source');

    nowDate = new Date('2026-12-14T11:01:00.000Z');
    await schedules.tick();

    const updated = await repos.schedules.get(created.id);
    expect(updated?.sessionId).toBe('ses_new_source');
    expect(updated?.enabled).toBe(true);
    const runs = await repos.schedules.listRuns(created.id, 5);
    expect(runs[0]?.status).toBe('skipped');
  });

  it('keeps in-flight protection across non-deferStart driver.start() and prevents late start from clearing archivedAt', async () => {
    const cwd = await makeTempProjectDir();
    const repos = createRepositories(':memory:');
    reposList.push(repos);
    await repos.agents.save({
      id: 'codex',
      name: 'Codex',
      command: 'codex',
      args: [],
      enabled: true,
      capabilities: {
        streaming: true,
        permissions: false,
        pause: false,
        resume: false,
        modelSwitch: false,
        reasoningSwitch: false
      }
    });

    let markDriverStarted!: () => void;
    const driverEntered = new Promise<void>(resolve => { markDriverStarted = resolve; });
    let releaseDriverStart!: () => void;
    const driverStartGate = new Promise<void>(resolve => { releaseDriverStart = resolve; });
    const stopMock = vi.fn(async () => undefined);

    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: () => ({
        start: async () => {
          markDriverStarted();
          await driverStartGate;
        },
        stop: stopMock,
        interrupt: async () => undefined,
        send: async () => undefined,
        resolvePermission: async () => undefined,
        onEvent: () => () => undefined
      }) as any
    });
    await runtime.registerProject(cwd);

    const app = await buildApp(runtime);
    apps.push(app);

    const startPromise = runtime.start({ agentId: 'codex', cwd });
    await driverEntered;

    const removeRes = await app.inject({
      method: 'DELETE',
      url: '/api/projects',
      payload: { cwd, archiveSessions: true }
    });
    expect(removeRes.statusCode).toBe(409);
    expect(removeRes.json().error.code).toBe('PROJECT_HAS_ACTIVE_SESSIONS');
    expect(await runtime.listProjects()).toHaveLength(1);

    releaseDriverStart();
    await expect(startPromise).rejects.toMatchObject({ code: 'START_ABORTED', statusCode: 409 });
    expect(stopMock).toHaveBeenCalledWith({ discardSession: true });

    const sessions = await repos.sessions.list();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.archivedAt).toBeTruthy();
  });

  it('keeps switchingMainSessionIds locked through refreshMainSystemPrompt and ensureCat when re-selecting a released session', async () => {
    const cwd = await makeTempProjectDir();
    const repos = createRepositories(':memory:');
    reposList.push(repos);
    const runtime = new AgentDockRuntime(repos);
    const assistant = new AssistantService({ databaseUrl: ':memory:', runtime, repos });
    assistants.push(assistant);
    await assistant.initialize();
    await runtime.registerProject(cwd);
    const stamp = '2026-12-14T10:00:00.000Z';
    await repos.sessions.save({
      id: 'ses_released',
      agentId: 'codex',
      state: 'idle',
      cwd,
      runId: 'run_released',
      createdAt: stamp,
      updatedAt: stamp
    });
    await repos.sessions.save({
      id: 'ses_other',
      agentId: 'codex',
      state: 'idle',
      cwd: '/tmp/other-project-unused',
      runId: 'run_other',
      createdAt: stamp,
      updatedAt: stamp
    });

    await assistant.setMainSession('ses_released');
    await assistant.setMainSession('ses_other');

    let markEnsureEntered!: () => void;
    const ensureEntered = new Promise<void>(resolve => { markEnsureEntered = resolve; });
    let releaseEnsure!: () => void;
    const ensureGate = new Promise<void>(resolve => { releaseEnsure = resolve; });
    const origEnsureCat = assistant.lifecycle.ensureCat.bind(assistant.lifecycle);
    vi.spyOn(assistant.lifecycle, 'ensureCat').mockImplementation(async () => {
      markEnsureEntered();
      await ensureGate;
      return origEnsureCat();
    });

    const app = await buildApp(runtime, { assistant });
    apps.push(app);

    const reselectPromise = assistant.setMainSession('ses_released');
    await ensureEntered;

    const blockedRemove = await app.inject({
      method: 'DELETE',
      url: '/api/projects',
      payload: { cwd, archiveSessions: true }
    });
    expect(blockedRemove.statusCode).toBe(409);
    expect(blockedRemove.json().error.code).toBe('MAIN_SESSION_SWITCHING');
    expect((await repos.sessions.get('ses_released'))?.archivedAt).toBeNull();

    releaseEnsure();
    await reselectPromise;
    expect(assistant.mainSessionId).toBe('ses_released');
  });

  it('does not mark a rebound one-shot schedule as completed when rebind happens right before disable()', async () => {
    const cwd = await makeTempProjectDir();
    const repos = createRepositories(':memory:');
    reposList.push(repos);
    const runtime = new AgentDockRuntime(repos);
    const stamp = '2026-12-14T10:00:00.000Z';
    await repos.sessions.save({
      id: 'ses_old_source',
      agentId: 'codex',
      state: 'idle',
      cwd,
      runId: 'run_old',
      createdAt: stamp,
      updatedAt: stamp
    });
    await repos.sessions.save({
      id: 'ses_new_source',
      agentId: 'codex',
      state: 'idle',
      cwd,
      runId: 'run_new',
      createdAt: stamp,
      updatedAt: stamp
    });

    let nowDate = new Date('2026-12-14T10:00:00.000Z');
    const schedules = new ScheduleService(
      repos.schedules,
      repos.sessions,
      {
        getSession: id => runtime.getSession(id),
        getTasks: id => runtime.getTasks(id),
        start: input => runtime.start(input),
        dispatch: (id, prompt, mode, agentPrompt, riskPolicy, origin) =>
          runtime.dispatch(id, prompt, mode, agentPrompt, riskPolicy, origin),
        archive: id => runtime.archive(id)
      },
      { clock: () => nowDate }
    );

    const created = await schedules.create({
      name: '一次性任务',
      sessionId: 'ses_old_source',
      delivery: 'append',
      runAt: '2026-12-14T11:00:00.000Z',
      timezone: 'UTC',
      prompt: '检查状态'
    });
    await runtime.archive('ses_old_source');

    // 模拟 attempt() 第一次 schedules.get() 仍看到旧绑定，随后在进入 disable() 读取前管理员完成换绑与重排。
    const origGet = repos.schedules.get.bind(repos.schedules);
    let getCallsDuringTick = 0;
    let rebound = false;
    vi.spyOn(repos.schedules, 'get').mockImplementation(async id => {
      if (id === created.id) {
        getCallsDuringTick++;
        if (getCallsDuringTick === 2 && !rebound) {
          rebound = true;
          const current = await origGet(id);
          if (current) {
            await repos.schedules.save({
              ...current,
              sessionId: 'ses_new_source',
              nextRunAt: '2026-12-14T12:00:00.000Z'
            });
          }
        }
      }
      return origGet(id);
    });

    nowDate = new Date('2026-12-14T11:01:00.000Z');
    await schedules.tick();

    const updated = await origGet(created.id);
    expect(updated?.sessionId).toBe('ses_new_source');
    expect(updated?.enabled).toBe(true);
    expect(updated?.nextRunAt).toBe('2026-12-14T12:00:00.000Z');
    const runs = await repos.schedules.listRuns(created.id, 5);
    expect(runs[0]?.status).toBe('skipped');
  });
});
