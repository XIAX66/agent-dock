import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import type { AgentConfig, Session } from '@agent-dock/agent-dock-shared';
import { AssistantService } from './assistant/service.js';
import { daemonRestart, daemonStart, daemonStatus, daemonStop } from './daemon/command.js';
import { formatDaemonStatus } from './daemon/command-format.js';
import {
  DAEMON_DIR_ENV,
  defaultDaemonDir,
  desktopDaemonDirPointerFile,
  isDaemonRunning,
  readDaemonStatus,
  readDesktopDaemonDir,
  resolveDaemonDir,
  writeLastDaemonDir,
  writeState
} from './daemon/daemon.js';
import {
  DESKTOP_BRIDGE_ENV_KEYS,
  DESKTOP_CLI_COMMAND_ENV,
  DESKTOP_INSTANCE_ENV,
  DESKTOP_LOG_FILE_ENV,
  DESKTOP_POINTER_ENABLED_ENV,
  DESKTOP_SHIM_DIR_ENV,
  isDesktopRuntime,
  isElectronExecutable,
  materializeDesktopCliShim,
  prependPathEntries,
  publishDesktopRuntimeState,
  renderPosixDesktopCliShim,
  renderWindowsCmdDesktopCliShim
} from './desktop-bridge.js';
import { sandboxEnv, sandboxPaths } from './dev-sandbox.js';
import { agentDockGroupToolsCommand, larkGroupToolsPrompt } from './lark/agent-tools.js';

const tempDirs: string[] = [];
const spawnedChildren: Array<ReturnType<typeof spawn>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function freePort(): Promise<number> {
  return await new Promise((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.once('error', rejectPort);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => {
        if (!addr || typeof addr === 'string') rejectPort(new Error('Expected TCP port'));
        else resolvePort(addr.port);
      });
    });
  });
}

async function waitForFileReady(file: string, timeoutMs = 20_000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const raw = readFileSync(file, 'utf8').trim();
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (parsed.ready === true && typeof parsed.address === 'string') return parsed;
      }
    } catch { /* not ready yet */ }
    await new Promise(r => setTimeout(r, 120));
  }
  throw new Error(`Timed out waiting for desktop state file: ${file}`);
}

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const child of spawnedChildren.splice(0)) {
    if (child.exitCode === null) {
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          resolve();
        }, 3_000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('desktop runtime auto-detection and cross-platform CLI bridge', () => {
  it('auto-detects desktop runtime from env or Electron versions and distinguishes Electron binaries from Node', () => {
    expect(isDesktopRuntime({ [DESKTOP_INSTANCE_ENV]: 'nonce-1' }, process.versions)).toBe(true);
    expect(isDesktopRuntime({}, { ...process.versions, electron: '45.3.0' } as NodeJS.ProcessVersions)).toBe(true);
    expect(isDesktopRuntime({}, { ...process.versions, electron: undefined } as unknown as NodeJS.ProcessVersions)).toBe(false);

    expect(isElectronExecutable('/Applications/AgentDock.app/Contents/Resources/node-runtime/node')).toBe(false);
    expect(isElectronExecutable('C:\\Program Files\\AgentDock\\resources\\node-runtime\\node.exe')).toBe(false);
    expect(isElectronExecutable('/Applications/AgentDock.app/Contents/MacOS/AgentDock')).toBe(true);
    expect(isElectronExecutable('C:\\Program Files\\AgentDock\\AgentDock.exe')).toBe(true);
  });

  it('deduplicates Windows Path/PATH casing when prepending shim directory', () => {
    const next = prependPathEntries(
      { Path: 'C:\\Windows\\System32;C:\\Tools', PATH: 'c:\\windows\\system32;C:\\Other' },
      ['C:\\Users\\Alice\\AppData\\Roaming\\AgentDock\\data\\bin'],
      'win32'
    );
    const keys = Object.keys(next).filter(k => k.toUpperCase() === 'PATH');
    expect(keys).toEqual(['Path']);
    expect(next.Path).toBe('C:\\Users\\Alice\\AppData\\Roaming\\AgentDock\\data\\bin;C:\\Windows\\System32;C:\\Tools;C:\\Other');
  });

  it('renders POSIX and Windows shims cleanly with spaces, Unicode paths, and optional ELECTRON_RUN_AS_NODE', () => {
    const macShim = renderPosixDesktopCliShim({
      nodePath: '/Applications/AgentDock Preview.app/Contents/MacOS/AgentDock',
      cliPath: '/Applications/AgentDock Preview.app/Contents/Resources/agentdock/dist/cli.js',
      daemonDir: "/Users/O'Connor/Library/Application Support/AgentDock/data/daemon",
      useElectronRunAsNode: true
    });
    expect(macShim).toContain('#!/bin/sh');
    expect(macShim).toContain("export AGENTDOCK_DAEMON_DIR='/Users/O'\\''Connor/Library/Application Support/AgentDock/data/daemon'");
    expect(macShim).toContain('export ELECTRON_RUN_AS_NODE=1');
    expect(macShim).toContain("exec '/Applications/AgentDock Preview.app/Contents/MacOS/AgentDock' '/Applications/AgentDock Preview.app/Contents/Resources/agentdock/dist/cli.js' \"$@\"");

    const winCmd = renderWindowsCmdDesktopCliShim({
      nodePath: 'C:\\Program Files\\AgentDock\\resources\\node-runtime\\node.exe',
      cliPath: 'C:\\Program Files\\AgentDock\\resources\\agentdock\\dist\\cli.js',
      daemonDir: 'C:\\Users\\Alice Smith\\AppData\\Roaming\\AgentDock\\data\\daemon',
      shimDir: 'C:\\Users\\Alice Smith\\AppData\\Roaming\\AgentDock\\data\\bin',
      useElectronRunAsNode: false
    });
    expect(winCmd).toContain('@echo off\r\nsetlocal DisableDelayedExpansion\r\n');
    expect(winCmd).toContain('for %%I in ("%~dp0..\\daemon") do set "AGENTDOCK_DAEMON_DIR=%%~fI"');
    expect(winCmd).toContain('"C:\\Program Files\\AgentDock\\resources\\node-runtime\\node.exe" "C:\\Program Files\\AgentDock\\resources\\agentdock\\dist\\cli.js" %*');
    expect(winCmd).toContain('exit /b %ERRORLEVEL%');
    expect(winCmd).not.toContain("'");
    expect(winCmd).not.toContain('ELECTRON_RUN_AS_NODE');

    const winChineseCmd = renderWindowsCmdDesktopCliShim({
      nodePath: 'C:\\Users\\王小明\\AppData\\Local\\Programs\\AgentDock\\resources\\node-runtime\\node.exe',
      cliPath: 'C:\\Users\\王小明\\AppData\\Local\\Programs\\AgentDock\\resources\\agentdock\\dist\\cli.js',
      daemonDir: 'C:\\Users\\王小明\\AppData\\Roaming\\AgentDock\\data\\daemon',
      shimDir: 'C:\\Users\\王小明\\AppData\\Roaming\\AgentDock\\data\\bin',
      env: { LOCALAPPDATA: 'C:\\Users\\王小明\\AppData\\Local', APPDATA: 'C:\\Users\\王小明\\AppData\\Roaming' }
    });
    expect(winChineseCmd).toContain('"%LOCALAPPDATA%\\Programs\\AgentDock\\resources\\node-runtime\\node.exe"');
    expect(winChineseCmd).not.toContain('chcp 65001');

    // Materialize Windows shim files (both .cmd and Git Bash POSIX wrapper) and macOS 0755 shim.
    const root = makeTempDir('agentdock-server-shim-');
    const winBridge = materializeDesktopCliShim({
      shimDir: join(root, 'win', 'bin'),
      daemonDir: join(root, 'win', 'daemon'),
      nodePath: 'C:\\Program Files\\AgentDock\\resources\\node-runtime\\node.exe',
      cliPath: 'C:\\Program Files\\AgentDock\\resources\\agentdock\\dist\\cli.js',
      platform: 'win32'
    });
    expect(winBridge.boundCliCommand).toBe('agent-dock');
    expect(existsSync(winBridge.windowsShimPath!)).toBe(true);
    expect(existsSync(winBridge.posixShimPath)).toBe(true);

    const macBridge = materializeDesktopCliShim({
      shimDir: join(root, 'mac', 'bin'),
      daemonDir: join(root, 'mac', 'daemon'),
      nodePath: '/Applications/AgentDock.app/Contents/Resources/node-runtime/node',
      cliPath: '/Applications/AgentDock.app/Contents/Resources/agentdock/dist/cli.js',
      platform: 'darwin'
    });
    expect(macBridge.boundCliCommand).toBe(`'${macBridge.shimPath}'`);
    if (process.platform !== 'win32') {
      expect(statSync(macBridge.shimPath).mode & 0o777).toBe(0o755);
    }
  });

  it('formats bound CLI commands safely for macOS Desktop, Windows Desktop, and Windows fallback without POSIX single quotes', () => {
    // Windows Desktop: uses PATH-resolved bare `agent-dock` (works in cmd.exe, PowerShell, Git Bash)
    expect(agentDockGroupToolsCommand(
      'C:\\Program Files\\AgentDock\\resources\\agentdock\\dist\\cli.js',
      'C:\\Program Files\\AgentDock\\resources\\node-runtime\\node.exe',
      undefined,
      { platform: 'win32', env: { [DESKTOP_CLI_COMMAND_ENV]: 'agent-dock' } }
    )).toBe('agent-dock');

    // Windows without shim: double-quoted paths, never POSIX single quotes
    const winFallback = agentDockGroupToolsCommand(
      'C:\\Program Files\\AgentDock\\resources\\agentdock\\dist\\cli.js',
      'C:\\Program Files\\AgentDock\\resources\\node-runtime\\node.exe',
      undefined,
      { platform: 'win32' }
    );
    expect(winFallback).not.toContain("'");
    expect(winFallback).toContain('"C:\\Program Files\\AgentDock\\resources\\node-runtime\\node.exe"');

    // macOS Desktop: uses quoted shim path (immune to path_helper shadowing & hides ELECTRON_RUN_AS_NODE)
    expect(agentDockGroupToolsCommand(
      '/Applications/AgentDock.app/Contents/Resources/agentdock/dist/cli.js',
      '/Applications/AgentDock.app/Contents/MacOS/AgentDock',
      undefined,
      { platform: 'darwin', shimCommand: "'/Users/alice/Library/Application Support/AgentDock/data/bin/agent-dock'" }
    )).toBe("'/Users/alice/Library/Application Support/AgentDock/data/bin/agent-dock'");

    // Windows group tools prompt examples use double quotes (safe in cmd.exe & PowerShell)
    const winPrompt = larkGroupToolsPrompt(true, 'agent-dock', false, 'win32');
    expect(winPrompt).toContain('agent-dock group send "我已定位问题，正在修复" --reply-to om_xxx --in-thread');
    expect(winPrompt).not.toContain("group send '我已定位问题，正在修复'");
  });

  it('resolves Desktop embedded server when no standalone daemon runs, isolates Desktop from CLI daemon, and blocks CLI stop/restart', async () => {
    const root = makeTempDir('agentdock-resolve-desktop-');
    const home = join(root, 'home');
    const cwd = join(root, 'work');
    const desktopData = join(root, 'Desktop Data');
    const desktopDaemonDir = join(desktopData, 'daemon');
    const desktopLog = join(root, 'logs', 'daemon.log');
    const cliRoot = join(root, 'cli-root');
    const cliDaemonDir = defaultDaemonDir(cliRoot);
    mkdirSync(home, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    mkdirSync(cliDaemonDir, { recursive: true });

    vi.stubEnv('HOME', home);
    vi.stubEnv(DAEMON_DIR_ENV, '');

    const published = publishDesktopRuntimeState({
      daemonDir: desktopDaemonDir,
      cwd,
      database: join(desktopData, 'agentdock.db'),
      host: '127.0.0.1',
      port: 4321,
      address: 'http://127.0.0.1:4321',
      webConsoleUrl: 'http://127.0.0.1:4321/?t=desktop-master-token',
      logFile: desktopLog,
      home,
      pointerEnabled: true
    });

    try {
      // 0600 permissions on POSIX state file containing webConsoleUrl
      if (process.platform !== 'win32') {
        expect(statSync(join(desktopDaemonDir, 'agentdock.state.json')).mode & 0o777).toBe(0o600);
      }
      // Desktop pointer is written separately; CLI last-daemon-dir is NOT overwritten.
      expect(readDesktopDaemonDir(home)).toBe(desktopDaemonDir);
      expect(existsSync(desktopDaemonDirPointerFile(home))).toBe(true);

      // External terminal with no standalone daemon auto-discovers live Desktop embedded server.
      expect(resolveDaemonDir(cwd, home, { env: {} })).toBe(desktopDaemonDir);
      // `daemon start` ignores Desktop pointer so standalone CLI daemon never collides with Desktop dir.
      expect(resolveDaemonDir(cwd, home, { includeDesktop: false, env: {} })).toBe(defaultDaemonDir(cwd));

      // status / stop / restart recognize Desktop-managed instance.
      const status = daemonStatus();
      expect(status).toMatchObject({
        running: true,
        ready: true,
        pid: process.pid,
        address: 'http://127.0.0.1:4321',
        logFile: desktopLog,
        managedBy: 'desktop'
      });
      expect(formatDaemonStatus(status)).toContain('桌面端内置服务');

      const stopResult = await daemonStop();
      expect(stopResult).toMatchObject({ ok: false, action: 'stop', running: true });
      expect(stopResult.error).toContain('桌面客户端托管');

      const restartResult = await daemonRestart({}, { serve: vi.fn() }, { HOME: home });
      expect(restartResult).toMatchObject({ ok: false, action: 'restart', running: true });
      expect(restartResult.error).toContain('桌面客户端托管');

      // When a standalone CLI daemon IS ALSO running:
      writeState(cliDaemonDir, {
        pid: process.pid,
        ready: true,
        startedAt: new Date().toISOString(),
        cwd: cliRoot,
        database: join(cliRoot, '.agentdock', 'agentdock.db'),
        address: 'http://127.0.0.1:4310'
      });
      writeLastDaemonDir(cliDaemonDir, home);

      // External terminal keeps talking to standalone CLI daemon (4310)...
      expect(resolveDaemonDir(cwd, home, { env: {} })).toBe(cliDaemonDir);
      // ...while Desktop sessions (pinned AGENTDOCK_DAEMON_DIR) stay strictly isolated on Desktop (4321)!
      expect(resolveDaemonDir(cwd, home, { env: { [DAEMON_DIR_ENV]: desktopDaemonDir } })).toBe(desktopDaemonDir);

      // Standalone `daemonStart` refuses only against standalone CLI daemon, not Desktop.
      const startResult = await daemonStart({ port: '4310' }, { serve: vi.fn() }, { HOME: home });
      expect(startResult.state).toBe('already-running');
    } finally {
      published.cleanup();
    }

    expect(isDaemonRunning(desktopDaemonDir)).toBe(false);
    expect(readDaemonStatus(desktopDaemonDir)).toBeUndefined();
  });

  it('strips Desktop bridge env keys inside dev sandbox so sandbox runs stay isolated from Desktop', () => {
    const sandbox = sandboxPaths('/repo', 4399);
    const base: NodeJS.ProcessEnv = {
      HOME: '/home/u',
      PATH: '/usr/bin',
      [DESKTOP_INSTANCE_ENV]: 'desktop-nonce',
      [DESKTOP_SHIM_DIR_ENV]: '/Users/u/Library/Application Support/AgentDock/data/bin',
      [DESKTOP_CLI_COMMAND_ENV]: 'agent-dock',
      [DESKTOP_LOG_FILE_ENV]: '/Users/u/Library/Application Support/AgentDock/logs/daemon.log',
      [DESKTOP_POINTER_ENABLED_ENV]: '1',
      [DAEMON_DIR_ENV]: '/Users/u/Library/Application Support/AgentDock/data/daemon'
    };
    const env = sandboxEnv(sandbox, base);
    for (const key of DESKTOP_BRIDGE_ENV_KEYS) {
      expect(env).not.toHaveProperty(key);
    }
    expect(env).not.toHaveProperty(DAEMON_DIR_ENV);
  });

  it('injects Desktop runtime auto-bridge hint into main session <agentdock-context> only in desktop mode', async () => {
    const root = makeTempDir('agentdock-assistant-desktop-ctx-');
    const db = join(root, 'agentdock.db');
    const repos = createRepositories(db);
    const mainSession: Session = {
      id: 'ses_main',
      agentId: 'codex',
      state: 'idle',
      cwd: root,
      source: 'assistant-main',
      runId: 'run_1',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    await repos.sessions.save(mainSession);
    await repos.config.set('assistant.main', mainSession.id);
    const fakeAgent: AgentConfig = {
      id: 'codex', name: 'Codex', command: process.execPath, args: [], protocol: 'acp',
      cwd: root, env: {}, permissionMode: 'full-trust', timeout: 10,
      capabilities: { pause: false, resume: true }, builtin: true
    };
    const fakeRuntime = {
      listAgents: async () => [fakeAgent],
      getSession: async (id: string) => repos.sessions.get(id),
      getSessionWithTitle: async (id: string) => repos.sessions.get(id),
      listSessions: async () => repos.sessions.list(),
      onTurnEvent: () => () => {},
      onEvent: () => () => {}
    } as any;

    const desktopAssistant = new AssistantService({
      databaseUrl: db,
      runtime: fakeRuntime,
      repos,
      runtimeMode: 'desktop'
    });
    await desktopAssistant.initialize();
    const composedDesktop = await desktopAssistant.composePrompt(mainSession, '你好');
    expect(composedDesktop).toContain('AgentDock 桌面客户端内置服务');
    expect(composedDesktop).toContain('无需独立 daemon');
    await desktopAssistant.close();

    const daemonDb = join(root, 'daemon.db');
    const daemonRepos = createRepositories(daemonDb);
    await daemonRepos.sessions.save(mainSession);
    await daemonRepos.config.set('assistant.main', mainSession.id);
    const daemonAssistant = new AssistantService({
      databaseUrl: daemonDb,
      runtime: { ...fakeRuntime, getSession: async (id: string) => daemonRepos.sessions.get(id), listSessions: async () => daemonRepos.sessions.list() } as any,
      repos: daemonRepos,
      runtimeMode: 'daemon'
    });
    await daemonAssistant.initialize();
    const composedDaemon = await daemonAssistant.composePrompt(mainSession, '你好');
    expect(composedDaemon).not.toContain('AgentDock 桌面客户端内置服务');
    await daemonAssistant.close();
    repos.close();
    daemonRepos.close();
  });

  it('completes full task start -> list -> show -> report -> review -> schedule closed loop against a real Desktop server with no standalone daemon and no global CLI', async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const builtCli = join(here, '..', 'dist', 'cli.js');
    if (!existsSync(builtCli)) {
      throw new Error(`Expected built CLI at ${builtCli}. Run \`pnpm build\` before running E2E test.`);
    }

    const root = makeTempDir('agentdock desktop e2e ');
    const fakeHome = join(root, 'isolated home');
    const dataDir = join(root, 'Application Support', 'AgentDock', 'data');
    const workspace = join(root, 'project repo');
    const database = join(dataDir, 'agentdock.db');
    const daemonDir = join(dataDir, 'daemon');
    const shimDir = join(dataDir, 'bin');
    const desktopLog = join(root, 'logs', 'daemon.log');
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(workspace, { recursive: true });

    const port = await freePort();
    const instanceToken = `desktop-e2e-${Date.now()}`;

    // Launch real built CLI in Desktop embedded mode (no standalone daemon, non-4310 port, web auth ON).
    const child = spawn(
      process.execPath,
      [builtCli, '--local-only', '--port', String(port), '--database', database, '--cwd', workspace],
      {
        cwd: dataDir,
        env: {
          ...process.env,
          HOME: fakeHome,
          AGENTDOCK_WEB_AUTH: 'on',
          AGENTDOCK_DISABLE_LARK_LISTENER: 'true',
          [DESKTOP_INSTANCE_ENV]: instanceToken,
          [DESKTOP_LOG_FILE_ENV]: desktopLog,
          [DESKTOP_POINTER_ENABLED_ENV]: '0',
          [DAEMON_DIR_ENV]: daemonDir,
          [DESKTOP_SHIM_DIR_ENV]: shimDir
        },
        stdio: ['ignore', 'pipe', 'pipe']
      }
    );
    spawnedChildren.push(child);

    let serverStderr = '';
    child.stderr?.on('data', chunk => { serverStderr += String(chunk); });

    const stateFile = join(daemonDir, 'agentdock.state.json');
    const liveState = await waitForFileReady(stateFile, 25_000).catch(err => {
      throw new Error(`${err instanceof Error ? err.message : String(err)}\nstderr:\n${serverStderr}`);
    });
    expect(liveState.managedBy).toBe('desktop');
    expect(liveState.port).toBe(port);
    expect(liveState.logFile).toBe(desktopLog);
    expect(typeof liveState.webConsoleUrl).toBe('string');

    // Verify shim was materialized automatically with zero global npm CLI and minimal PATH (no system node in PATH!).
    const shimPath = join(shimDir, process.platform === 'win32' ? 'agent-dock.cmd' : 'agent-dock');
    expect(existsSync(shimPath)).toBe(true);
    const minimalPath = process.platform === 'win32'
      ? `${shimDir};${process.env.SystemRoot ?? 'C:\\Windows'}\\System32`
      : `${shimDir}:/usr/bin:/bin`;

    const runBareCli = (args: string[], extraEnv: NodeJS.ProcessEnv = {}) => {
      const env: NodeJS.ProcessEnv = {
        HOME: fakeHome,
        PATH: minimalPath,
        ...extraEnv
      };
      if (process.platform === 'win32') {
        return spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', 'agent-dock', ...args], {
          cwd: workspace,
          env,
          encoding: 'utf8'
        });
      }
      return spawnSync('agent-dock', args, {
        cwd: workspace,
        env,
        encoding: 'utf8'
      });
    };

    // 1. status --json works with bare `agent-dock` and minimal PATH (no AGENTDOCK_DAEMON_DIR passed — shim defaults it!).
    const statusRes = runBareCli(['status', '--json']);
    expect(statusRes.status, statusRes.stderr).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout);
    expect(statusJson).toMatchObject({
      ok: true,
      running: true,
      ready: true,
      managedBy: 'desktop',
      address: `http://127.0.0.1:${port}`,
      logFile: desktopLog
    });

    // 2. api command authenticates against AGENTDOCK_WEB_AUTH=on via 0600 state cookie.
    const apiRes = runBareCli(['api', '/api/desktop/instance']);
    expect(apiRes.status, apiRes.stderr).toBe(0);
    expect(JSON.parse(apiRes.stdout)).toMatchObject({ token: instanceToken });

    // 3. Seed a mock agent + main session in Desktop's SQLite DB so `task start` can dispatch without needing real Claude/Codex API keys.
    const mockAgentFixture = join(here, '..', '..', '..', 'tests', 'fixtures', 'mock-acp-agent.mjs');
    const repos = createRepositories(database);
    const mockAgent: AgentConfig = {
      id: 'mock-desktop',
      name: 'Mock Desktop Agent',
      command: process.execPath,
      args: [mockAgentFixture],
      protocol: 'acp',
      cwd: workspace,
      env: {},
      permissionMode: 'full-trust',
      timeout: 30,
      capabilities: { pause: false, resume: true },
      builtin: false
    };
    const nowIso = new Date().toISOString();
    const mainSession: Session = {
      id: 'ses_desktop_main',
      agentId: mockAgent.id,
      state: 'idle',
      cwd: workspace,
      source: 'assistant-main',
      runId: 'run_desktop_main',
      createdAt: nowIso,
      updatedAt: nowIso
    };
    await repos.agents.save(mockAgent);
    await repos.sessions.save(mainSession);
    await repos.config.set('assistant.main', mainSession.id);
    repos.close();

    // 4. Main session dispatches a side task via bare `agent-dock task start`!
    const startTaskRes = runBareCli(
      [
        'task', 'start',
        '--title', '桌面端无 daemon 派活验证',
        '--notes', '由桌面端桥接 CLI 派发',
        '--done-when', '侧边会话成功汇报完成',
        '--agent', mockAgent.id,
        '--cwd', workspace,
        '--json'
      ],
      { agentdock_session_id: mainSession.id }
    );
    expect(startTaskRes.status, startTaskRes.stderr).toBe(0);
    const startedTask = JSON.parse(startTaskRes.stdout).task as { id: string; sessionId: string; state: string };
    expect(startedTask.id).toMatch(/^atask_/);
    expect(startedTask.sessionId).toMatch(/^ses_/);

    // 5. `task list` & `task show` & `session list` all work against Desktop's DB & server!
    const listRes = runBareCli(['task', 'list', '--json'], { agentdock_session_id: mainSession.id });
    expect(listRes.status, listRes.stderr).toBe(0);
    expect((JSON.parse(listRes.stdout).tasks as Array<{ id: string }>).some(t => t.id === startedTask.id)).toBe(true);

    const showRes = runBareCli(['task', 'show', startedTask.id, '--json']);
    expect(showRes.status, showRes.stderr).toBe(0);
    expect(JSON.parse(showRes.stdout).task.id).toBe(startedTask.id);

    const sessionsRes = runBareCli(['session', 'list', '--json']);
    expect(sessionsRes.status, sessionsRes.stderr).toBe(0);
    expect((JSON.parse(sessionsRes.stdout) as Array<{ id: string }>).some(s => s.id === startedTask.sessionId)).toBe(true);

    const sessionShowRes = runBareCli(['session', 'show', startedTask.sessionId, '--json']);
    expect(sessionShowRes.status, sessionShowRes.stderr).toBe(0);
    expect(JSON.parse(sessionShowRes.stdout).session.id).toBe(startedTask.sessionId);

    // 6. Side session reports completion via bare `agent-dock task report`!
    const reportRes = runBareCli(
      ['task', 'report', '--kind', 'done', '--text', '桌面端 CLI 桥接派活闭环验证通过', '--evidence', 'E2E ok', '--json'],
      { agentdock_session_id: startedTask.sessionId }
    );
    expect(reportRes.status, reportRes.stderr).toBe(0);
    expect(JSON.parse(reportRes.stdout).task.state).toBe('review');

    // 7. Main session reviews and accepts the task via bare `agent-dock task review`!
    const reviewRes = runBareCli(
      ['task', 'review', startedTask.id, '--verdict', 'accepted', '--check', '侧边会话成功汇报完成=met:已收到 done 汇报', '--json'],
      { agentdock_session_id: mainSession.id }
    );
    expect(reviewRes.status, reviewRes.stderr).toBe(0);
    expect(JSON.parse(reviewRes.stdout).task.state).toBe('closed');

    // 8. Schedule CLI also communicates with Desktop's embedded server!
    const schedRes = runBareCli(
      ['schedule', 'add', '桌面端定时检查', '--every', '30m', '--delivery', 'append', '--main', '--json'],
      { agentdock_session_id: mainSession.id }
    );
    expect(schedRes.status, schedRes.stderr).toBe(0);
    const createdScheduleId = (JSON.parse(schedRes.stdout) as { id: string }).id;
    expect(createdScheduleId).toMatch(/^sch_/);

    const schedListRes = runBareCli(['schedule', 'list', '--all', '--json']);
    expect(schedListRes.status, schedListRes.stderr).toBe(0);
    expect((JSON.parse(schedListRes.stdout) as Array<{ id: string }>).some(item => item.id === createdScheduleId)).toBe(true);

    // 9. CLI `stop` refuses to kill Desktop-managed server cleanly.
    const stopRes = runBareCli(['stop']);
    expect(stopRes.status).toBe(1);
    expect(stopRes.stdout).toContain('桌面客户端托管');

    // 10. Graceful shutdown clears Desktop state cleanly so status reports not running.
    child.kill('SIGTERM');
    await new Promise<void>(resolve => child.once('exit', () => resolve()));
    const afterStatus = runBareCli(['status', '--json']);
    expect(afterStatus.status).toBe(0);
    expect(JSON.parse(afterStatus.stdout).running).toBe(false);
  }, 90_000);
});
