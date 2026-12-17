import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const requireCjs = createRequire(import.meta.url);
const cliBridge = requireCjs('./cli-bridge.cjs') as {
  DAEMON_DIR_ENV: string;
  DESKTOP_INSTANCE_ENV: string;
  DESKTOP_SHIM_DIR_ENV: string;
  DESKTOP_CLI_COMMAND_ENV: string;
  DESKTOP_LOG_FILE_ENV: string;
  DESKTOP_POINTER_ENABLED_ENV: string;
  posixShellQuote(value: string): string;
  isElectronExecutable(execPath: string, electronExecPath?: string): boolean;
  resolvePathEnvKey(env: NodeJS.ProcessEnv, platform?: NodeJS.Platform): string;
  withPrependedPath(env: NodeJS.ProcessEnv, entries: string[], platform?: NodeJS.Platform, appendEntries?: string[]): NodeJS.ProcessEnv;
  buildDesktopShellPath(options: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    home?: string;
    spawnSync?: (...args: unknown[]) => { stdout?: string; stderr?: string };
    prependDirs?: string[];
    appendDirs?: string[];
  }): string;
  resolveDesktopRuntimeBinary(options: {
    isPackaged: boolean;
    resourcesPath: string;
    repoRoot: string;
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    electronExecPath?: string;
    checkedBinary?: (file: string) => boolean;
    findSystemNode?: () => string;
  }): { cli: string; node: string; useElectronRunAsNode: boolean };
  renderPosixCliShim(options: {
    nodePath: string;
    cliPath: string;
    daemonDir: string;
    useElectronRunAsNode?: boolean;
    forWindowsGitBash?: boolean;
  }): string;
  renderWindowsCmdCliShim(options: {
    nodePath: string;
    cliPath: string;
    daemonDir: string;
    shimDir?: string;
    useElectronRunAsNode?: boolean;
    env?: NodeJS.ProcessEnv;
  }): string;
  materializeDesktopCliBridge(options: {
    dataDir: string;
    nodePath: string;
    cliPath: string;
    platform?: NodeJS.Platform;
    useElectronRunAsNode?: boolean;
    env?: NodeJS.ProcessEnv;
  }): {
    shimDir: string;
    daemonDir: string;
    commandName: 'agent-dock';
    shimPath: string;
    posixShimPath: string;
    windowsShimPath?: string;
    boundCliCommand: string;
  };
  buildDesktopServerEnv(options: {
    baseEnv?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    home?: string;
    bridge: { shimDir: string; daemonDir: string; boundCliCommand: string };
    nodePath?: string;
    instanceToken: string;
    logPath?: string;
    isolatedProfile?: boolean;
    useElectronRunAsNode?: boolean;
    shellPathValue?: string;
  }): NodeJS.ProcessEnv;
  clearDesktopDaemonStateIfOwned(daemonDir: string, pid?: number): void;
};

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('desktop CLI bridge (macOS + Windows)', () => {
  it('distinguishes bundled standalone Node from Electron executables', () => {
    expect(cliBridge.isElectronExecutable('/Applications/AgentDock.app/Contents/Resources/node-runtime/node')).toBe(false);
    expect(cliBridge.isElectronExecutable('C:\\Program Files\\AgentDock\\resources\\node-runtime\\node.exe')).toBe(false);
    expect(cliBridge.isElectronExecutable('/Applications/AgentDock.app/Contents/MacOS/AgentDock')).toBe(true);
    expect(cliBridge.isElectronExecutable('C:\\Program Files\\AgentDock\\AgentDock.exe')).toBe(true);
    expect(cliBridge.isElectronExecutable('/tmp/Electron.app/Contents/MacOS/Electron')).toBe(true);
    expect(cliBridge.isElectronExecutable('/custom/runtime', '/custom/runtime')).toBe(true);
  });

  it('resolves packaged Node runtime on macOS and Windows and falls back to Electron with ELECTRON_RUN_AS_NODE when needed', () => {
    const macPackaged = cliBridge.resolveDesktopRuntimeBinary({
      isPackaged: true,
      resourcesPath: '/Applications/AgentDock Preview.app/Contents/Resources',
      repoRoot: '/repo',
      platform: 'darwin',
      electronExecPath: '/Applications/AgentDock Preview.app/Contents/MacOS/AgentDock',
      checkedBinary: file => file.endsWith('/node-runtime/node')
    });
    expect(macPackaged).toEqual({
      cli: '/Applications/AgentDock Preview.app/Contents/Resources/agentdock/dist/cli.js',
      node: '/Applications/AgentDock Preview.app/Contents/Resources/node-runtime/node',
      useElectronRunAsNode: false
    });

    const winPackaged = cliBridge.resolveDesktopRuntimeBinary({
      isPackaged: true,
      resourcesPath: 'C:\\Program Files\\AgentDock\\resources',
      repoRoot: 'D:\\repo',
      platform: 'win32',
      electronExecPath: 'C:\\Program Files\\AgentDock\\AgentDock.exe',
      checkedBinary: file => file.endsWith('\\node-runtime\\node.exe')
    });
    expect(winPackaged).toEqual({
      cli: 'C:\\Program Files\\AgentDock\\resources\\agentdock\\dist\\cli.js',
      node: 'C:\\Program Files\\AgentDock\\resources\\node-runtime\\node.exe',
      useElectronRunAsNode: false
    });

    const winElectronFallback = cliBridge.resolveDesktopRuntimeBinary({
      isPackaged: true,
      resourcesPath: 'C:\\Program Files\\AgentDock\\resources',
      repoRoot: 'D:\\repo',
      platform: 'win32',
      electronExecPath: 'C:\\Program Files\\AgentDock\\AgentDock.exe',
      checkedBinary: file => file.endsWith('AgentDock.exe')
    });
    expect(winElectronFallback).toEqual({
      cli: 'C:\\Program Files\\AgentDock\\resources\\agentdock\\dist\\cli.js',
      node: 'C:\\Program Files\\AgentDock\\AgentDock.exe',
      useElectronRunAsNode: true
    });
  });

  it('builds Windows PATH without invoking /bin/bash or injecting Unix directories, and deduplicates Path/PATH', () => {
    const fakeSpawn = vi.fn();
    const pathValue = cliBridge.buildDesktopShellPath({
      platform: 'win32',
      home: 'C:\\Users\\Alice Smith',
      env: {
        Path: 'C:\\Windows\\System32;C:\\Users\\Alice Smith\\AppData\\Roaming\\npm',
        PATH: 'c:\\windows\\system32;C:\\Tools',
        USERPROFILE: 'C:\\Users\\Alice Smith',
        APPDATA: 'C:\\Users\\Alice Smith\\AppData\\Roaming',
        LOCALAPPDATA: 'C:\\Users\\Alice Smith\\AppData\\Local',
        ProgramFiles: 'C:\\Program Files'
      },
      spawnSync: fakeSpawn,
      prependDirs: ['C:\\Users\\Alice Smith\\AppData\\Roaming\\AgentDock\\data\\bin']
    });
    expect(fakeSpawn).not.toHaveBeenCalled();
    expect(pathValue).not.toContain('/opt/homebrew');
    expect(pathValue).not.toContain('/usr/bin');
    const entries = pathValue.split(';');
    expect(entries[0]).toBe('C:\\Users\\Alice Smith\\AppData\\Roaming\\AgentDock\\data\\bin');
    expect(entries.filter(item => item.toLowerCase() === 'c:\\windows\\system32')).toHaveLength(1);
    expect(entries).toContain('C:\\Users\\Alice Smith\\AppData\\Roaming\\npm');
    expect(entries).toContain('C:\\Program Files\\Git\\cmd');
  });

  it('materializes macOS shim with spaces/apostrophes, 0755 permissions, ELECTRON_RUN_AS_NODE guard, and zero tokens', () => {
    const root = makeTempDir("agentdock-mac O'Connor ");
    const dataDir = join(root, 'Application Support', 'AgentDock', 'data');
    const fakeCli = join(root, 'AgentDock Preview.app', 'Contents', 'Resources', 'agentdock', 'dist', 'cli.js');
    mkdirSync(join(root, 'AgentDock Preview.app', 'Contents', 'Resources', 'agentdock', 'dist'), { recursive: true });
    writeFileSync(
      fakeCli,
      'process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), daemonDir: process.env.AGENTDOCK_DAEMON_DIR, runAsNode: process.env.ELECTRON_RUN_AS_NODE || null })); process.exit(3);\n',
      'utf8'
    );

    const bridge = cliBridge.materializeDesktopCliBridge({
      dataDir,
      nodePath: process.execPath,
      cliPath: fakeCli,
      platform: 'darwin',
      useElectronRunAsNode: true
    });

    expect(bridge.shimPath).toBe(join(dataDir, 'bin', 'agent-dock'));
    expect(bridge.boundCliCommand).toBe(cliBridge.posixShellQuote(bridge.shimPath));
    const script = readFileSync(bridge.shimPath, 'utf8');
    expect(script).toContain('#!/bin/sh');
    expect(script).toContain('export ELECTRON_RUN_AS_NODE=1');
    expect(script).toContain('if [ -z "${AGENTDOCK_DAEMON_DIR:-}" ]; then');
    expect(script).not.toContain('?t=');
    expect(script).not.toContain('agentdock_web');

    if (process.platform !== 'win32') {
      expect(statSync(bridge.shimPath).mode & 0o777).toBe(0o755);
      // Execute the generated POSIX shim directly in a clean minimal env.
      const run = spawnSync(bridge.shimPath, ['task', 'start', '--title', '带空格 和 "引号"', '--json'], {
        encoding: 'utf8',
        env: { PATH: '/usr/bin:/bin' }
      });
      expect(run.status).toBe(3);
      expect(JSON.parse(run.stdout)).toEqual({
        argv: ['task', 'start', '--title', '带空格 和 "引号"', '--json'],
        daemonDir: bridge.daemonDir,
        runAsNode: '1'
      });

      // Explicit AGENTDOCK_DAEMON_DIR override must be respected.
      const overrideRun = spawnSync(bridge.shimPath, ['status'], {
        encoding: 'utf8',
        env: { PATH: '/usr/bin:/bin', AGENTDOCK_DAEMON_DIR: '/custom/override/daemon' }
      });
      expect(JSON.parse(overrideRun.stdout).daemonDir).toBe('/custom/override/daemon');
    }
  });

  it('materializes Windows .cmd + Git Bash shims safe for spaces, cmd.exe, PowerShell, and non-ASCII usernames', () => {
    const root = makeTempDir('agentdock-win-bridge-');
    const dataDir = join(root, 'data');
    const winEnv = {
      USERPROFILE: 'C:\\Users\\张三',
      APPDATA: 'C:\\Users\\张三\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\张三\\AppData\\Local',
      ProgramFiles: 'C:\\Program Files'
    };

    const bridge = cliBridge.materializeDesktopCliBridge({
      dataDir,
      nodePath: 'C:\\Users\\张三\\AppData\\Local\\Programs\\AgentDock\\resources\\node-runtime\\node.exe',
      cliPath: 'C:\\Users\\张三\\AppData\\Local\\Programs\\AgentDock\\resources\\agentdock\\dist\\cli.js',
      platform: 'win32',
      useElectronRunAsNode: false,
      env: winEnv
    });

    expect(bridge.boundCliCommand).toBe('agent-dock');
    expect(bridge.windowsShimPath).toBe(join(dataDir, 'bin', 'agent-dock.cmd'));
    expect(bridge.posixShimPath).toBe(join(dataDir, 'bin', 'agent-dock'));

    const cmdScript = readFileSync(bridge.windowsShimPath!, 'utf8');
    expect(cmdScript).toContain('\r\n');
    expect(cmdScript).toContain('@echo off\r\nsetlocal DisableDelayedExpansion\r\n');
    // Sibling daemon dir uses pure-ASCII %~dp0..\daemon and LOCALAPPDATA substitution avoids CP936 mojibake.
    expect(cmdScript).toContain('for %%I in ("%~dp0..\\daemon") do set "AGENTDOCK_DAEMON_DIR=%%~fI"');
    expect(cmdScript).toContain('"%LOCALAPPDATA%\\Programs\\AgentDock\\resources\\node-runtime\\node.exe"');
    expect(cmdScript).toContain('"%LOCALAPPDATA%\\Programs\\AgentDock\\resources\\agentdock\\dist\\cli.js" %*');
    expect(cmdScript).toContain('exit /b %ERRORLEVEL%');
    expect(cmdScript).not.toContain('chcp 65001');
    expect(cmdScript).not.toContain("'");
    expect(cmdScript).not.toContain('ELECTRON_RUN_AS_NODE');

    // Custom non-ASCII path outside env prefixes enables chcp 65001 fallback, and Electron binary sets ELECTRON_RUN_AS_NODE=1.
    const customCmd = cliBridge.renderWindowsCmdCliShim({
      nodePath: 'D:\\软件\\100%测试\\AgentDock.exe',
      cliPath: 'D:\\软件\\100%测试\\resources\\agentdock\\dist\\cli.js',
      daemonDir: 'D:\\数据\\AgentDock\\daemon',
      shimDir: 'C:\\Other\\bin',
      useElectronRunAsNode: true,
      env: winEnv
    });
    expect(customCmd).toContain('chcp 65001 >nul 2>nul');
    expect(customCmd).toContain('set "ELECTRON_RUN_AS_NODE=1"');
    expect(customCmd).toContain('"D:\\软件\\100%%测试\\AgentDock.exe"');
    expect(customCmd).toContain('"D:\\软件\\100%%测试\\resources\\agentdock\\dist\\cli.js" %*');

    // Companion Git Bash shim converts Windows backslashes to forward slashes for MSYS2 exec.
    const gitBashScript = readFileSync(bridge.posixShimPath, 'utf8');
    expect(gitBashScript).toContain('#!/bin/sh');
    expect(gitBashScript).toContain("'C:/Users/张三/AppData/Local/Programs/AgentDock/resources/node-runtime/node.exe'");
    expect(gitBashScript).toContain("'C:/Users/张三/AppData/Local/Programs/AgentDock/resources/agentdock/dist/cli.js' \"$@\"");
  });

  it('builds isolated Desktop server env without duplicate Windows PATH keys or inherited daemon markers', () => {
    const serverEnv = cliBridge.buildDesktopServerEnv({
      platform: 'win32',
      home: 'C:\\Users\\Alice',
      baseEnv: {
        Path: 'C:\\Windows\\System32',
        PATH: 'C:\\Tools',
        AGENTDOCK_DAEMONIZED: '1',
        AGENTDOCK_DAEMON_CWD: 'C:\\OldDaemon',
        AGENTDOCK_DAEMON_DIR: 'C:\\OldDaemon\\.agentdock\\daemon',
        agentdock_session_id: 'ses_parent',
        agentdock_database: 'C:\\OldDaemon\\.agentdock\\agentdock.db',
        agentdock_group_tools_token: 'v1.secret'
      },
      bridge: {
        shimDir: 'C:\\Users\\Alice\\AppData\\Roaming\\AgentDock\\data\\bin',
        daemonDir: 'C:\\Users\\Alice\\AppData\\Roaming\\AgentDock\\data\\daemon',
        boundCliCommand: 'agent-dock'
      },
      nodePath: 'C:\\Program Files\\AgentDock\\resources\\node-runtime\\node.exe',
      instanceToken: 'inst-123',
      logPath: 'C:\\Users\\Alice\\AppData\\Roaming\\AgentDock\\logs\\daemon.log',
      isolatedProfile: true,
      useElectronRunAsNode: false
    });

    const pathKeys = Object.keys(serverEnv).filter(key => key.toUpperCase() === 'PATH');
    expect(pathKeys).toEqual(['Path']);
    const pathEntries = serverEnv.Path!.split(';');
    expect(pathEntries[0]).toBe('C:\\Users\\Alice\\AppData\\Roaming\\AgentDock\\data\\bin');
    expect(pathEntries.at(-1)).toBe('C:\\Program Files\\AgentDock\\resources\\node-runtime');
    expect(serverEnv.AGENTDOCK_DAEMON_DIR).toBe('C:\\Users\\Alice\\AppData\\Roaming\\AgentDock\\data\\daemon');
    expect(serverEnv.AGENTDOCK_DESKTOP_INSTANCE).toBe('inst-123');
    expect(serverEnv.AGENTDOCK_DESKTOP_CLI_COMMAND).toBe('agent-dock');
    expect(serverEnv.AGENTDOCK_DESKTOP_POINTER_ENABLED).toBe('0');
    expect(serverEnv.AGENTDOCK_WEB_AUTH).toBe('on');
    expect(serverEnv).not.toHaveProperty('AGENTDOCK_DAEMONIZED');
    expect(serverEnv).not.toHaveProperty('AGENTDOCK_DAEMON_CWD');
    expect(serverEnv).not.toHaveProperty('agentdock_session_id');
    expect(serverEnv).not.toHaveProperty('agentdock_database');
    expect(serverEnv).not.toHaveProperty('agentdock_group_tools_token');
    expect(serverEnv).not.toHaveProperty('ELECTRON_RUN_AS_NODE');
  });

  it('clears desktop daemon state only when owned by the exiting server PID', () => {
    const dir = makeTempDir('agentdock-owned-cleanup-');
    writeFileSync(join(dir, 'agentdock.state.json'), JSON.stringify({ pid: 4242, ready: true }));
    writeFileSync(join(dir, 'agentdock.pid'), '4242\n');

    cliBridge.clearDesktopDaemonStateIfOwned(dir, 9999);
    expect(JSON.parse(readFileSync(join(dir, 'agentdock.state.json'), 'utf8')).pid).toBe(4242);

    cliBridge.clearDesktopDaemonStateIfOwned(dir, 4242);
    expect(readFileSync(join(dir, 'agentdock.state.json'), 'utf8')).toBe('');
    expect(readFileSync(join(dir, 'agentdock.pid'), 'utf8')).toBe('');
  });
});
