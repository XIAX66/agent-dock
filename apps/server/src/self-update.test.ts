import Fastify from 'fastify';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { AutoUpdateWorkloadSnapshot, ConfigRepository } from '@agent-dock/agent-dock-shared';
import { describeUpdateFailure, evaluateAutoInstallGate, registerSelfUpdateRoutes, SelfUpdateService } from './self-update.js';
import { compareVersions, distTagForVersion } from './update.js';

const daemonEnv = (dir: string) => ({ HOME: dir, AGENTDOCK_DAEMONIZED: '1', AGENTDOCK_DAEMON_CWD: dir, AGENTDOCK_DAEMON_STARTED_AT: 'now' });

function memoryConfigRepo(): ConfigRepository & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    async get(key: string) { return store.get(key); },
    async set(key: string, value: string) { store.set(key, value); }
  };
}

const idleWorkload = (lastActivityAt?: number): AutoUpdateWorkloadSnapshot => ({
  activeTurns: 0,
  activeTasks: 0,
  queuedTasks: 0,
  activeProcesses: 0,
  pendingPermissions: 0,
  activeLarkTurns: 0,
  ...(lastActivityAt !== undefined ? { lastActivityAt } : {})
});

describe('version comparison', () => {
  it('orders by semver including prerelease segments', () => {
    expect(compareVersions('0.4.61-beta.20261015.1', '0.4.60-beta.20261014.1')).toBeGreaterThan(0);
    // 本地 pack 的版本比 registry 高时不能判成「有新版本」。
    expect(compareVersions('0.4.30-beta.20261001.1', '0.4.60-beta.20261014.1')).toBeLessThan(0);
    expect(compareVersions('0.4.23', '0.4.23-beta.20261014.1')).toBeGreaterThan(0);
    expect(compareVersions('0.4.23-beta.20261014.2', '0.4.23-beta.20261014.10')).toBeLessThan(0);
    expect(compareVersions('0.10.0', '0.9.9')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
  });

  it('infers the dist-tag from the running version', () => {
    expect(distTagForVersion('0.4.60-beta.20261014.1')).toBe('beta');
    expect(distTagForVersion('0.1.22-fix.3')).toBe('fix');
    expect(distTagForVersion('0.4.23')).toBe('latest');
  });
});

describe('SelfUpdateService', () => {
  it('caches the registry check and only reports newer versions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ad-update-'));
    const runNpm = vi.fn(async () => '"0.4.61-beta.20261015.1"');
    let clock = 0;
    const service = new SelfUpdateService({ currentVersion: '0.4.60-beta.20261014.1', packageName: '@agent-dock/cli', cliEntrypoint: '/x/cli.js', env: daemonEnv(dir), runNpm, now: () => clock });
    expect(await service.status()).toMatchObject({ distTag: 'beta', latestVersion: '0.4.61-beta.20261015.1', updateAvailable: true, canUpdate: true, updating: false, runtime: 'daemon' });
    clock = 10 * 60_000;
    await service.status();
    expect(runNpm).toHaveBeenCalledTimes(1);
    expect(runNpm).toHaveBeenCalledWith(['view', '@agent-dock/cli@beta', 'version', '--json']);
    clock = 31 * 60_000;
    await service.status();
    expect(runNpm).toHaveBeenCalledTimes(2);

    const ahead = new SelfUpdateService({ currentVersion: '0.4.62-beta.20261016.1', packageName: 'p', cliEntrypoint: '/x', env: daemonEnv(dir), runNpm });
    expect((await ahead.status()).updateAvailable).toBe(false);
  });

  it('reports check failures without throwing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ad-update-'));
    const service = new SelfUpdateService({ currentVersion: '0.4.23', packageName: 'p', cliEntrypoint: '/x', env: daemonEnv(dir), runNpm: async () => { throw new Error('ENOTFOUND registry.npmjs.org\nmore'); } });
    expect(await service.status()).toMatchObject({ updateAvailable: false, checkError: '检查新版本失败：ENOTFOUND registry.npmjs.org' });
  });

  it('spawns a detached `agent-dock update` without daemon markers and blocks a second trigger', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ad-update-'));
    const lockFile = join(dir, 'update.lock');
    let exit: ((code: number | null) => void) | undefined;
    const spawnUpdate = vi.fn((_args: string[], _options: { cwd: string; env: NodeJS.ProcessEnv; logFile: string }) => ({ pid: process.pid, onExit: (listener: (code: number | null) => void) => { exit = listener; } }));
    const service = new SelfUpdateService({ currentVersion: '0.4.60-beta.20261014.1', packageName: '@agent-dock/cli', cliEntrypoint: '/g/cli.js', env: daemonEnv(dir), lockFile, runNpm: async () => '"0.4.61-beta.20261015.1"', spawnUpdate });

    expect(await service.start()).toMatchObject({ updating: true });
    const [args, options] = spawnUpdate.mock.calls[0]!;
    expect(args).toEqual(['/g/cli.js', 'update', '--dist-tag', 'beta']);
    expect(options.cwd).toBe(dir);
    expect(options.env.AGENTDOCK_DAEMONIZED).toBeUndefined();
    expect(options.env.AGENTDOCK_DAEMON_CWD).toBeUndefined();
    expect(readFileSync(lockFile, 'utf8')).toBe(String(process.pid));
    await expect(service.start()).rejects.toMatchObject({ code: 'UPDATE_IN_PROGRESS' });

    // 成功时当前进程会被重启杀掉；还能收到退出码说明失败了，要把原因留给界面。
    mkdirSync(dirname(options.logFile), { recursive: true });
    writeFileSync(options.logFile, 'npm error code EACCES\nnpm error path /usr/local/lib/node_modules\n');
    exit!(1);
    expect(existsSync(lockFile)).toBe(false);
    const status = await service.status();
    expect(status.updating).toBe(false);
    expect(status.lastError).toContain('npm install -g @agent-dock/cli@beta && agent-dock restart');
    expect(status.lastError).toContain('写权限');
  });

  it('refuses to update in foreground mode or when already up to date', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ad-update-'));
    const spawnUpdate = vi.fn();
    const foreground = new SelfUpdateService({ currentVersion: '0.4.23', packageName: 'p', cliEntrypoint: '/x', env: { HOME: dir }, runNpm: async () => '"0.4.24"', spawnUpdate });
    expect(await foreground.status()).toMatchObject({ canUpdate: false, runtime: 'foreground' });
    await expect(foreground.start()).rejects.toMatchObject({ code: 'UPDATE_REQUIRES_DAEMON' });
    const current = new SelfUpdateService({ currentVersion: '0.4.24', packageName: 'p', cliEntrypoint: '/x', env: daemonEnv(dir), runNpm: async () => '"0.4.24"', spawnUpdate });
    await expect(current.start()).rejects.toMatchObject({ code: 'UPDATE_NOT_AVAILABLE' });
    expect(spawnUpdate).not.toHaveBeenCalled();
  });

  it('does not touch npm or offer the npm flow in the desktop shell', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ad-update-'));
    const runNpm = vi.fn(async () => '"0.4.24"');
    const spawnUpdate = vi.fn();
    const service = new SelfUpdateService({ currentVersion: '0.4.23', packageName: 'p', cliEntrypoint: '/x', env: { HOME: dir, AGENTDOCK_DESKTOP_INSTANCE: 'instance' }, runNpm, spawnUpdate });
    expect(await service.status()).toMatchObject({ runtime: 'desktop', updateAvailable: false, canUpdate: false, updating: false });
    expect(runNpm).not.toHaveBeenCalled();
    await expect(service.start()).rejects.toMatchObject({ code: 'UPDATE_DESKTOP_MANAGED' });
    expect(spawnUpdate).not.toHaveBeenCalled();
  });

  it('does not spawn two updaters when two starts race the registry check', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ad-update-'));
    const lockFile = join(dir, 'update.lock');
    let release: (() => void) | undefined;
    const runNpm = vi.fn(() => new Promise<string>(resolve => { release = () => resolve('"0.4.24"'); }));
    const spawnUpdate = vi.fn(() => ({ pid: process.pid, onExit: () => {} }));
    const service = new SelfUpdateService({ currentVersion: '0.4.23', packageName: 'p', cliEntrypoint: '/x', env: daemonEnv(dir), lockFile, runNpm, spawnUpdate });

    const first = service.start();
    await expect(service.start()).rejects.toMatchObject({ code: 'UPDATE_IN_PROGRESS' });
    release!();
    await first;
    expect(spawnUpdate).toHaveBeenCalledTimes(1);
  });

  it('takes over a stale lock left by a dead process', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ad-update-'));
    const lockFile = join(dir, 'update.lock');
    writeFileSync(lockFile, '99999999');
    const service = new SelfUpdateService({ currentVersion: '0.4.23', packageName: 'p', cliEntrypoint: '/x', env: daemonEnv(dir), lockFile, runNpm: async () => '"0.4.24"', spawnUpdate: () => ({ pid: process.pid, onExit: () => {} }) });
    expect((await service.start()).updating).toBe(true);
    expect(readFileSync(lockFile, 'utf8')).toBe(String(process.pid));
  });

  it('stops reporting an update in progress once the lock is older than any real update', async () => {
    // 升级成功时旧 daemon 被杀，锁留下来；里面的 pid 之后被别的进程复用，不能因此一直显示「正在升级」。
    const dir = mkdtempSync(join(tmpdir(), 'ad-update-'));
    const lockFile = join(dir, 'update.lock');
    writeFileSync(lockFile, String(process.pid));
    let clock = Date.now();
    const service = new SelfUpdateService({ currentVersion: '0.4.23', packageName: 'p', cliEntrypoint: '/x', env: daemonEnv(dir), lockFile, runNpm: async () => '"0.4.23"', now: () => clock });
    expect((await service.status()).updating).toBe(true);
    clock += 16 * 60_000;
    expect((await service.status()).updating).toBe(false);
  });

  it('turns a generic npm failure into a manual command hint', () => {
    expect(describeUpdateFailure('npm error 404 Not Found', 'p', 'beta')).toBe('升级失败：npm error 404 Not Found。可在终端手动执行：npm install -g p@beta && agent-dock restart');
    expect(describeUpdateFailure('npm error 404 Not Found', 'p', 'beta', 'https://bnpm.example.com')).toBe(
      '升级失败：npm error 404 Not Found。可在终端手动执行：npm install -g p@beta --registry=https://bnpm.example.com && agent-dock restart'
    );
  });
});

describe('SelfUpdateService optional auto-update policy & safety gates (#130)', () => {
  it('stays completely opt-in by default and never checks or installs in scheduler tick', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ad-auto-default-'));
    const runNpm = vi.fn(async () => '"0.4.32"');
    const spawnUpdate = vi.fn();
    const service = new SelfUpdateService({
      currentVersion: '0.4.31',
      packageName: '@agent-dock/cli',
      cliEntrypoint: '/x/cli.js',
      env: daemonEnv(dir),
      runNpm,
      spawnUpdate
    });
    const decision = await service.runSchedulerTick();
    expect(decision).toMatchObject({ action: 'skip', reason: 'auto_check_disabled' });
    expect(runNpm).not.toHaveBeenCalled();
    expect(spawnUpdate).not.toHaveBeenCalled();
  });

  it('supports check-and-notify only (autoCheck=true, autoInstall=false) with per-version notification dedupe', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ad-auto-notify-'));
    let clock = Date.parse('2026-12-18T10:00:00Z');
    const runNpm = vi.fn(async () => '"0.4.32"');
    const spawnUpdate = vi.fn();
    const onNotify = vi.fn();
    const service = new SelfUpdateService({
      currentVersion: '0.4.31',
      packageName: '@agent-dock/cli',
      cliEntrypoint: '/x/cli.js',
      env: daemonEnv(dir),
      runNpm,
      spawnUpdate,
      onNotify,
      now: () => clock
    });

    await service.updatePolicy({ autoCheck: true, autoInstall: false, notifyOnAvailable: true });
    const first = await service.runSchedulerTick();
    expect(first).toMatchObject({ action: 'skip', reason: 'auto_install_disabled' });
    expect(spawnUpdate).not.toHaveBeenCalled();
    expect(onNotify).toHaveBeenCalledTimes(1);
    expect(onNotify).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'update_available',
      currentVersion: '0.4.31',
      targetVersion: '0.4.32'
    }));

    // Next check cycle for the same version must not spam duplicate notifications
    clock += 35 * 60_000;
    await service.runSchedulerTick();
    expect(runNpm).toHaveBeenCalledTimes(2);
    expect(onNotify).toHaveBeenCalledTimes(1);
    expect(spawnUpdate).not.toHaveBeenCalled();
  });

  it('defers auto-install when active turns, tasks, queued work, processes, permissions, or Lark turns exist, then installs once idle', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ad-auto-busy-'));
    const lockFile = join(dir, 'update.lock');
    let clock = Date.parse('2026-12-18T19:30:00Z'); // 03:30 Asia/Singapore
    let workload: AutoUpdateWorkloadSnapshot = {
      activeTurns: 1,
      activeTasks: 1,
      queuedTasks: 0,
      activeProcesses: 0,
      pendingPermissions: 0,
      activeLarkTurns: 1,
      lastActivityAt: clock
    };
    const spawnUpdate = vi.fn(() => ({ pid: process.pid, onExit: () => {} }));
    const logs: string[] = [];
    const service = new SelfUpdateService({
      currentVersion: '0.4.31',
      packageName: '@agent-dock/cli',
      cliEntrypoint: '/g/cli.js',
      env: daemonEnv(dir),
      lockFile,
      runNpm: async () => '"0.4.32"',
      spawnUpdate,
      getWorkload: () => workload,
      log: { info: m => logs.push(m), warn: m => logs.push(m) },
      now: () => clock
    });

    await service.updatePolicy({
      autoInstall: true,
      onlyWhenIdle: true,
      idleMinutes: 5,
      window: { enabled: true, start: '03:00', end: '06:00', timezone: 'Asia/Singapore' }
    });

    // 1. Busy with active turn + Lark turn -> deferred, never spawns
    const d1 = await service.runSchedulerTick();
    expect(d1).toMatchObject({ action: 'skip', reason: 'busy' });
    expect(spawnUpdate).not.toHaveBeenCalled();
    expect(logs.some(line => line.includes('event=deferred') && line.includes('reason=busy'))).toBe(true);

    // 2. Active work finishes, but only 2 minutes of idle cooldown elapsed (< 5m)
    const finishedAt = clock + 60_000;
    clock = finishedAt + 2 * 60_000;
    workload = idleWorkload(finishedAt);
    const d2 = await service.runSchedulerTick();
    expect(d2).toMatchObject({ action: 'skip', reason: 'idle_cooldown' });
    expect(spawnUpdate).not.toHaveBeenCalled();

    // 3. After full 5m idle cooldown inside window -> installs safely!
    clock = finishedAt + 5 * 60_000;
    const d3 = await service.runSchedulerTick();
    expect(d3).toMatchObject({ action: 'install', targetVersion: '0.4.32' });
    expect(spawnUpdate).toHaveBeenCalledTimes(1);
    expect((await service.status()).updating).toBe(true);
  });

  it('enforces hard active-task safety gate even when onlyWhenIdle is false', async () => {
    const decision = evaluateAutoInstallGate({
      runtime: 'daemon',
      policy: {
        autoCheck: true,
        checkIntervalMinutes: 30,
        notifyOnAvailable: true,
        autoInstall: true,
        onlyWhenIdle: false,
        idleMinutes: 0,
        maxDeferMinutes: 120,
        window: { enabled: false, start: '03:00', end: '06:00' }
      },
      nowMs: Date.now(),
      currentVersion: '0.4.31',
      latestVersion: '0.4.32',
      updating: false,
      workload: { activeTurns: 0, activeTasks: 0, queuedTasks: 0, activeProcesses: 0, pendingPermissions: 0, activeLarkTurns: 1 },
      failureState: { consecutiveFailures: 0 }
    });
    expect(decision).toMatchObject({ action: 'skip', reason: 'busy' });
  });

  it('defers outside time window (including cross-midnight) and triggers once inside', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ad-auto-win-'));
    const lockFile = join(dir, 'update.lock');
    // 22:30 Asia/Singapore == 14:30Z -> outside 23:00-05:00
    let clock = Date.parse('2026-12-18T14:30:00Z');
    const spawnUpdate = vi.fn(() => ({ pid: process.pid, onExit: () => {} }));
    const service = new SelfUpdateService({
      currentVersion: '0.4.31',
      packageName: '@agent-dock/cli',
      cliEntrypoint: '/g/cli.js',
      env: daemonEnv(dir),
      lockFile,
      runNpm: async () => '"0.4.32"',
      spawnUpdate,
      getWorkload: () => idleWorkload(),
      now: () => clock
    });

    await service.updatePolicy({
      autoInstall: true,
      idleMinutes: 0,
      window: { enabled: true, start: '23:00', end: '05:00', timezone: 'Asia/Singapore' }
    });

    const before = await service.runSchedulerTick();
    expect(before).toMatchObject({ action: 'skip', reason: 'outside_window' });
    expect(spawnUpdate).not.toHaveBeenCalled();

    // Advance into 00:15 SGT (cross-midnight inside window!) == 16:15Z
    clock = Date.parse('2026-12-18T16:15:00Z');
    const inside = await service.runSchedulerTick();
    expect(inside).toMatchObject({ action: 'install', targetVersion: '0.4.32' });
    expect(spawnUpdate).toHaveBeenCalledTimes(1);
  });

  it('alerts on maxDeferMinutes timeout while still refusing to kill active tasks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ad-auto-defer-'));
    let clock = Date.parse('2026-12-18T10:00:00Z');
    const onNotify = vi.fn();
    const spawnUpdate = vi.fn();
    const service = new SelfUpdateService({
      currentVersion: '0.4.31',
      packageName: '@agent-dock/cli',
      cliEntrypoint: '/g/cli.js',
      env: daemonEnv(dir),
      runNpm: async () => '"0.4.32"',
      spawnUpdate,
      onNotify,
      getWorkload: () => ({ ...idleWorkload(), activeTasks: 2 }),
      now: () => clock
    });

    await service.updatePolicy({ autoInstall: true, maxDeferMinutes: 60, notifyOnAvailable: false });
    await service.runSchedulerTick();
    expect((await service.status()).autoUpdate.deferTimedOut).toBe(false);
    expect(onNotify).not.toHaveBeenCalled();

    clock += 65 * 60_000;
    const afterTimeout = await service.runSchedulerTick();
    expect(afterTimeout).toMatchObject({ action: 'skip', reason: 'busy', deferTimedOut: true });
    expect(spawnUpdate).not.toHaveBeenCalled();
    expect((await service.status()).autoUpdate.deferTimedOut).toBe(true);
    expect(onNotify).toHaveBeenCalledTimes(1);
    expect(onNotify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'defer_timeout', targetVersion: '0.4.32' }));
  });

  it('aborts auto-install cleanly on TOCTOU re-check if workload turns busy during npm view', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ad-auto-toctou-'));
    const lockFile = join(dir, 'update.lock');
    let workload: AutoUpdateWorkloadSnapshot = idleWorkload();
    let checkCalls = 0;
    const runNpm = vi.fn(async () => {
      checkCalls += 1;
      // Second npm view happens inside start({ source: 'auto' }); simulate a turn starting mid-check!
      if (checkCalls === 2) {
        workload = { ...idleWorkload(), activeTurns: 1 };
      }
      return '"0.4.32"';
    });
    const spawnUpdate = vi.fn();
    const service = new SelfUpdateService({
      currentVersion: '0.4.31',
      packageName: '@agent-dock/cli',
      cliEntrypoint: '/g/cli.js',
      env: daemonEnv(dir),
      lockFile,
      runNpm,
      spawnUpdate,
      getWorkload: () => workload
    });

    await service.updatePolicy({ autoInstall: true, idleMinutes: 0 });
    const decision = await service.runSchedulerTick();
    expect(decision).toMatchObject({ action: 'skip', reason: 'busy' });
    expect(spawnUpdate).not.toHaveBeenCalled();
    const st = await service.status();
    expect(st.updating).toBe(false);
    expect(st.autoUpdate.consecutiveFailures).toBe(0);
    expect(st.lastError).toBeUndefined();
  });

  it('applies exponential backoff on failures, blocks a bad version after 3 failures, and auto-resets when a newer version is published', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ad-auto-backoff-'));
    const lockFile = join(dir, 'update.lock');
    const config = memoryConfigRepo();
    let clock = Date.parse('2026-12-18T10:00:00Z');
    let published = '0.4.32';
    const exits: Array<(code: number | null) => void> = [];
    const spawnUpdate = vi.fn((_args: string[], opts: { logFile: string }) => {
      mkdirSync(dirname(opts.logFile), { recursive: true });
      writeFileSync(opts.logFile, 'npm error E404 broken tarball\n');
      return { pid: process.pid, onExit: (cb: (code: number | null) => void) => { exits.push(cb); } };
    });
    const onNotify = vi.fn();
    const service = new SelfUpdateService({
      currentVersion: '0.4.31',
      packageName: '@agent-dock/cli',
      cliEntrypoint: '/g/cli.js',
      env: daemonEnv(dir),
      lockFile,
      config,
      runNpm: async () => JSON.stringify(published),
      spawnUpdate,
      onNotify,
      getWorkload: () => idleWorkload(),
      now: () => clock
    });

    await service.updatePolicy({ autoInstall: true, idleMinutes: 0, notifyOnAvailable: false });

    // Failure #1 -> 30m backoff
    await service.runSchedulerTick();
    expect(spawnUpdate).toHaveBeenCalledTimes(1);
    exits.shift()!(1);
    let st = await service.status();
    expect(st.autoUpdate.consecutiveFailures).toBe(1);
    expect(st.autoUpdate.backoffUntil).toBe(clock + 30 * 60_000);
    expect(st.autoUpdate.blockedVersion).toBeUndefined();
    expect(st.lastError).toContain('E404 broken tarball');

    // +10m: still in backoff -> skipped
    clock += 10 * 60_000;
    expect(await service.runSchedulerTick()).toMatchObject({ action: 'skip', reason: 'backoff' });
    expect(spawnUpdate).toHaveBeenCalledTimes(1);

    // +31m from failure #1 -> attempt #2 fails -> 120m backoff
    clock += 21 * 60_000;
    await service.runSchedulerTick();
    expect(spawnUpdate).toHaveBeenCalledTimes(2);
    exits.shift()!(1);
    st = await service.status();
    expect(st.autoUpdate.consecutiveFailures).toBe(2);
    expect(st.autoUpdate.backoffUntil).toBe(clock + 120 * 60_000);

    // +60m: still in backoff
    clock += 60 * 60_000;
    expect(await service.runSchedulerTick()).toMatchObject({ action: 'skip', reason: 'backoff' });
    expect(spawnUpdate).toHaveBeenCalledTimes(2);

    // +121m from failure #2 -> attempt #3 fails -> version 0.4.32 permanently paused!
    clock += 61 * 60_000;
    await service.runSchedulerTick();
    expect(spawnUpdate).toHaveBeenCalledTimes(3);
    exits.shift()!(1);
    st = await service.status();
    expect(st.autoUpdate.consecutiveFailures).toBe(3);
    expect(st.autoUpdate.blockedVersion).toBe('0.4.32');

    // Even 24h later, broken 0.4.32 is NEVER retried automatically
    clock += 24 * 60 * 60_000;
    expect(await service.runSchedulerTick()).toMatchObject({ action: 'skip', reason: 'version_blocked' });
    expect(spawnUpdate).toHaveBeenCalledTimes(3);

    // Once a newer fixed version 0.4.33 is published, auto-block resets and installs 0.4.33!
    published = '0.4.33';
    clock += 35 * 60_000;
    const recovered = await service.runSchedulerTick({ forceCheck: true });
    expect(recovered).toMatchObject({ action: 'install', targetVersion: '0.4.33' });
    expect(spawnUpdate).toHaveBeenCalledTimes(4);
    expect(onNotify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'install_failed', targetVersion: '0.4.32' }));
  });

  it('blocks auto-install in foreground and desktop modes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ad-auto-modes-'));
    const spawnUpdate = vi.fn();
    const runNpm = vi.fn(async () => '"0.4.32"');

    // Foreground: can check, NEVER auto-installs
    const fg = new SelfUpdateService({
      currentVersion: '0.4.31',
      packageName: '@agent-dock/cli',
      cliEntrypoint: '/g/cli.js',
      env: { HOME: dir },
      runNpm,
      spawnUpdate,
      getWorkload: () => idleWorkload()
    });
    await fg.updatePolicy({ autoInstall: true, idleMinutes: 0 });
    expect(await fg.runSchedulerTick()).toMatchObject({ action: 'skip', reason: 'requires_daemon' });
    expect(runNpm).toHaveBeenCalledTimes(1);
    expect(spawnUpdate).not.toHaveBeenCalled();

    // Desktop: NEVER calls npm or spawns updater
    runNpm.mockClear();
    const desktop = new SelfUpdateService({
      currentVersion: '0.4.31',
      packageName: '@agent-dock/cli',
      cliEntrypoint: '/g/cli.js',
      env: { HOME: dir, AGENTDOCK_DESKTOP_INSTANCE: 'desktop-1' },
      runNpm,
      spawnUpdate
    });
    await desktop.updatePolicy({ autoInstall: true });
    desktop.startScheduler();
    expect(await desktop.runSchedulerTick()).toMatchObject({ action: 'skip', reason: 'desktop_managed' });
    expect(runNpm).not.toHaveBeenCalled();
    expect(spawnUpdate).not.toHaveBeenCalled();
    await desktop.close();
  });

  it('persists policy & failure state across restarts and supports custom bnpm registry and distTag', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ad-auto-persist-'));
    const lockFile = join(dir, 'update.lock');
    const config = memoryConfigRepo();
    const runNpm = vi.fn(async () => '"0.4.35-beta.1"');
    const spawnUpdate = vi.fn(() => ({ pid: process.pid, onExit: () => {} }));

    const first = new SelfUpdateService({
      currentVersion: '0.4.31',
      packageName: '@agent-dock/cli',
      cliEntrypoint: '/g/cli.js',
      env: daemonEnv(dir),
      lockFile,
      config,
      runNpm,
      spawnUpdate,
      getWorkload: () => idleWorkload()
    });
    await first.updatePolicy({
      autoInstall: true,
      checkIntervalMinutes: 45,
      idleMinutes: 0,
      distTag: 'beta',
      registry: 'https://bnpm.internal.example.com/',
      window: { enabled: true, start: '02:00', end: '05:00', timezone: 'Asia/Singapore' }
    });

    // Fresh service loads persisted policy via initialize()
    const restored = new SelfUpdateService({
      currentVersion: '0.4.31',
      packageName: '@agent-dock/cli',
      cliEntrypoint: '/g/cli.js',
      env: daemonEnv(dir),
      lockFile,
      config,
      runNpm,
      spawnUpdate,
      getWorkload: () => idleWorkload(),
      now: () => Date.parse('2026-12-18T19:00:00Z') // 03:00 Asia/Singapore
    });
    await restored.initialize();
    expect(restored.getPolicy()).toEqual({
      autoCheck: true,
      checkIntervalMinutes: 45,
      notifyOnAvailable: true,
      autoInstall: true,
      onlyWhenIdle: true,
      idleMinutes: 0,
      maxDeferMinutes: 120,
      window: { enabled: true, start: '02:00', end: '05:00', timezone: 'Asia/Singapore' },
      distTag: 'beta',
      registry: 'https://bnpm.internal.example.com'
    });

    await restored.runSchedulerTick();
    expect(runNpm).toHaveBeenCalledWith(['view', '@agent-dock/cli@beta', 'version', '--json', '--registry=https://bnpm.internal.example.com']);
    expect(spawnUpdate).toHaveBeenCalledWith(
      ['/g/cli.js', 'update', '--dist-tag', 'beta', '--registry', 'https://bnpm.internal.example.com'],
      expect.any(Object)
    );
  });

  it('prevents concurrent manual start and auto tick from spawning two updaters', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ad-auto-race-'));
    const lockFile = join(dir, 'update.lock');
    let releaseNpm: (() => void) | undefined;
    const runNpm = vi.fn(() => new Promise<string>(resolve => { releaseNpm = () => resolve('"0.4.32"'); }));
    const spawnUpdate = vi.fn(() => ({ pid: process.pid, onExit: () => {} }));

    const service = new SelfUpdateService({
      currentVersion: '0.4.31',
      packageName: '@agent-dock/cli',
      cliEntrypoint: '/g/cli.js',
      env: daemonEnv(dir),
      lockFile,
      runNpm,
      spawnUpdate,
      getWorkload: () => idleWorkload()
    });
    await service.updatePolicy({ autoInstall: true, idleMinutes: 0 });

    const manual = service.start();
    const auto = service.runSchedulerTick();
    releaseNpm!();
    await manual;
    const autoDecision = await auto;
    expect(autoDecision).toMatchObject({ action: 'skip', reason: 'update_in_progress' });
    expect(spawnUpdate).toHaveBeenCalledTimes(1);
  });

  it('exposes GET/PUT/PATCH /api/system/update/policy routes with strict validation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ad-auto-routes-'));
    const config = memoryConfigRepo();
    const service = new SelfUpdateService({
      currentVersion: '0.4.31',
      packageName: '@agent-dock/cli',
      cliEntrypoint: '/g/cli.js',
      env: daemonEnv(dir),
      config,
      runNpm: async () => '"0.4.31"'
    });
    await service.initialize();

    const app = Fastify();
    registerSelfUpdateRoutes(app, service);

    const initial = await app.inject({ method: 'GET', url: '/api/system/update/policy' });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toMatchObject({
      runtime: 'daemon',
      canUpdate: true,
      policy: { autoCheck: false, autoInstall: false }
    });

    const bad = await app.inject({
      method: 'PUT',
      url: '/api/system/update/policy',
      payload: { window: { start: '99:99' } }
    });
    expect(bad.statusCode).toBe(400);

    const updated = await app.inject({
      method: 'PUT',
      url: '/api/system/update/policy',
      payload: { autoCheck: true, checkIntervalMinutes: 60, window: { enabled: true, start: '23:00', end: '05:00' } }
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({
      policy: {
        autoCheck: true,
        autoInstall: false,
        checkIntervalMinutes: 60,
        window: { enabled: true, start: '23:00', end: '05:00' }
      }
    });

    const patched = await app.inject({
      method: 'PATCH',
      url: '/api/system/update/policy',
      payload: { autoInstall: true, idleMinutes: 10 }
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().policy).toMatchObject({ autoCheck: true, autoInstall: true, idleMinutes: 10 });

    await app.close();
  });
});
