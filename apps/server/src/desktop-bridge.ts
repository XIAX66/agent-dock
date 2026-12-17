import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve, win32 } from 'node:path';
import type { AccessUrl } from './access-urls.js';
import {
  clearState,
  DAEMON_DIR_ENV,
  readDaemonStatus,
  writeDesktopDaemonDir,
  writePidFile,
  writeState
} from './daemon/daemon.js';

/**
 * 桌面端运行态识别与跨平台 CLI 桥接（macOS + Windows + Linux）。
 *
 * 桌面壳启动内置服务时，不再依赖独立的 `agent-dock start` daemon 或全局安装的 `@agent-dock/cli`：
 * 1. 自动识别桌面端运行环境（`AGENTDOCK_DESKTOP_INSTANCE` / `process.versions.electron`）；
 * 2. 在用户数据目录 `<dataDir>/bin/` 原子物化轻量跨平台 CLI shim（macOS/Linux `0755` POSIX wrapper；
 *    Windows 同时生成 `agent-dock.cmd` 给 cmd.exe/PowerShell 及 `agent-dock` 给 Git Bash/MSYS2），
 *    并将 `<dataDir>/bin/` 注入服务与所有子 Agent 的 `PATH` 最前端；
 * 3. 在 `<dataDir>/daemon/` 以 `0600` 原子写入运行态 `agentdock.state.json`（不覆盖独立 CLI daemon 的
 *    `~/.agentdock/last-daemon-dir`，仅另写 `~/.agentdock/desktop-daemon-dir` 供外部终端回退发现）；
 * 4. shim 中绝不写入任何认证 token / `?t=` 凭证，每次调用实时从 `0600` 状态文件读取当前端口与凭证，
 *    支持桌面端重启换端口、令牌轮换以及与独立 CLI daemon 并发隔离。
 */

export const DESKTOP_INSTANCE_ENV = 'AGENTDOCK_DESKTOP_INSTANCE';
export const DESKTOP_SHIM_DIR_ENV = 'AGENTDOCK_DESKTOP_SHIM_DIR';
export const DESKTOP_CLI_COMMAND_ENV = 'AGENTDOCK_DESKTOP_CLI_COMMAND';
export const DESKTOP_LOG_FILE_ENV = 'AGENTDOCK_DESKTOP_LOG_FILE';
export const DESKTOP_POINTER_ENABLED_ENV = 'AGENTDOCK_DESKTOP_POINTER_ENABLED';

export const DESKTOP_BRIDGE_ENV_KEYS = [
  DESKTOP_INSTANCE_ENV,
  DESKTOP_SHIM_DIR_ENV,
  DESKTOP_CLI_COMMAND_ENV,
  DESKTOP_LOG_FILE_ENV,
  DESKTOP_POINTER_ENABLED_ENV
] as const;

export function isDesktopRuntime(
  env: NodeJS.ProcessEnv = process.env,
  versions: NodeJS.ProcessVersions = process.versions
): boolean {
  return Boolean(env[DESKTOP_INSTANCE_ENV]?.trim()) || Boolean(versions?.electron);
}

/** 判断可执行文件是否为 Electron 二进制（调用 JS 入口时必须开启 ELECTRON_RUN_AS_NODE=1，避免拉起新 GUI 窗口）。 */
export function isElectronExecutable(
  execPath: string = process.execPath,
  versions: NodeJS.ProcessVersions = process.versions
): boolean {
  if (versions?.electron) return true;
  const normalized = execPath.trim().replaceAll('\\', '/');
  const base = (normalized.split('/').pop() ?? '').toLowerCase();
  if (!base || base === 'node' || base === 'node.exe' || /^node\d+(?:\.exe)?$/.test(base)) {
    return false;
  }
  return base === 'electron'
    || base === 'electron.exe'
    || base === 'agentdock'
    || base === 'agentdock.exe'
    || /\/electron(?:\.app\/contents\/macos\/|$)/i.test(normalized)
    || /\/agentdock\.app\/contents\/macos\//i.test(normalized);
}

export function posixShellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function windowsCmdLiteralQuote(value: string): string {
  return `"${value.replaceAll('%', '%%')}"`;
}

export function resolvePathEnvKey(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform !== 'win32') return 'PATH';
  return Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH';
}

export function prependPathEntries(
  env: NodeJS.ProcessEnv,
  entries: readonly string[],
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
  const pathKey = resolvePathEnvKey(env, platform);
  const pathDelimiter = platform === 'win32' ? ';' : ':';
  const next: NodeJS.ProcessEnv = { ...env };
  const existingValues: string[] = [];

  if (platform === 'win32') {
    for (const key of Object.keys(next)) {
      if (key.toUpperCase() === 'PATH') {
        if (next[key]) existingValues.push(next[key]!);
        delete next[key];
      }
    }
  } else if (next[pathKey]) {
    existingValues.push(next[pathKey]!);
  }

  const seen = new Set<string>();
  const merged: string[] = [];
  const push = (raw?: string) => {
    for (const part of String(raw ?? '').split(pathDelimiter)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const dedupeKey = platform === 'win32' ? trimmed.toLowerCase() : trimmed;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      merged.push(trimmed);
    }
  };

  for (const entry of entries) push(entry);
  for (const existing of existingValues) push(existing);
  next[pathKey] = merged.join(pathDelimiter);
  return next;
}

/** 同步更新当前进程的 PATH，供当前服务端派生的所有子进程（Agent / 终端 / Watch）继承。 */
export function ensureProcessPathEntry(
  entry: string,
  platform: NodeJS.Platform = process.platform
): void {
  const trimmed = entry.trim();
  if (!trimmed) return;
  const pathKey = resolvePathEnvKey(process.env, platform);
  const updated = prependPathEntries(process.env, [trimmed], platform);
  if (platform === 'win32') {
    for (const key of Object.keys(process.env)) {
      if (key.toUpperCase() === 'PATH' && key !== pathKey) {
        delete process.env[key];
      }
    }
  }
  process.env[pathKey] = updated[pathKey];
}

export interface DesktopCliShimRenderOptions {
  nodePath: string;
  cliPath: string;
  daemonDir: string;
  shimDir?: string;
  tsxLoader?: string;
  useElectronRunAsNode?: boolean;
  /** 为 Windows 下的 Git Bash / MSYS2 生成扩展名无关的 POSIX shim。 */
  forWindowsGitBash?: boolean;
  env?: NodeJS.ProcessEnv;
}

const HAS_NON_ASCII = /[^\x00-\x7f]/;

function toGitBashPath(rawPath: string): string {
  return rawPath.replaceAll('\\', '/');
}

function normalizeWinPathForCompare(rawPath: string): string {
  return win32.resolve(rawPath.replaceAll('/', '\\')).replace(/\\+$/, '').toLowerCase();
}

function substituteWindowsEnvPrefix(
  rawPath: string,
  env: NodeJS.ProcessEnv
): { value: string; usesEnvVar: boolean } {
  const normalized = rawPath.replaceAll('/', '\\');
  if (!HAS_NON_ASCII.test(normalized)) {
    return { value: normalized, usesEnvVar: false };
  }
  const candidates = ['LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'ProgramFiles', 'ProgramFiles(x86)'] as const;
  const lower = normalized.toLowerCase();
  for (const varName of candidates) {
    const actualKey = Object.keys(env).find(key => key.toLowerCase() === varName.toLowerCase());
    const prefixRaw = actualKey ? env[actualKey]?.trim() : undefined;
    if (!prefixRaw) continue;
    const prefix = prefixRaw.replaceAll('/', '\\').replace(/\\+$/, '');
    const lowerPrefix = prefix.toLowerCase();
    if (lower === lowerPrefix) {
      return { value: `%${varName}%`, usesEnvVar: true };
    }
    if (lower.startsWith(`${lowerPrefix}\\`)) {
      const rest = normalized.slice(prefix.length);
      return { value: `%${varName}%${rest.replaceAll('%', '%%')}`, usesEnvVar: true };
    }
  }
  return { value: normalized, usesEnvVar: false };
}

function formatWinCmdArg(rawPath: string, env: NodeJS.ProcessEnv): { quoted: string; hasNonAscii: boolean } {
  const substituted = substituteWindowsEnvPrefix(rawPath, env);
  const body = substituted.usesEnvVar ? substituted.value : substituted.value.replaceAll('%', '%%');
  return {
    quoted: `"${body}"`,
    hasNonAscii: HAS_NON_ASCII.test(body)
  };
}

export function renderPosixDesktopCliShim(options: DesktopCliShimRenderOptions): string {
  const nodePath = options.forWindowsGitBash ? toGitBashPath(options.nodePath) : options.nodePath;
  const cliPath = options.forWindowsGitBash ? toGitBashPath(options.cliPath) : options.cliPath;
  const daemonDir = options.daemonDir;
  const lines = [
    '#!/bin/sh',
    '# Managed by AgentDock Desktop CLI Bridge (auto-generated; do not edit)',
    'if [ -z "${AGENTDOCK_DAEMON_DIR:-}" ]; then',
    `  export ${DAEMON_DIR_ENV}=${posixShellQuote(daemonDir)}`,
    'fi'
  ];
  if (options.useElectronRunAsNode) {
    lines.push('export ELECTRON_RUN_AS_NODE=1');
  }
  const args = [
    posixShellQuote(nodePath),
    ...(options.tsxLoader ? ['--import', posixShellQuote(options.tsxLoader)] : []),
    posixShellQuote(cliPath),
    '"$@"'
  ];
  lines.push(`exec ${args.join(' ')}`);
  return `${lines.join('\n')}\n`;
}

export function renderWindowsCmdDesktopCliShim(options: DesktopCliShimRenderOptions): string {
  const env = options.env ?? process.env;
  const normalizedDaemon = normalizeWinPathForCompare(options.daemonDir);
  const relativeSiblingDaemon = options.shimDir
    ? normalizeWinPathForCompare(win32.join(options.shimDir, '..', 'daemon'))
    : undefined;
  const canUseRelativeDaemonDir = Boolean(relativeSiblingDaemon && normalizedDaemon === relativeSiblingDaemon);

  const nodeArg = formatWinCmdArg(options.nodePath, env);
  const cliArg = formatWinCmdArg(options.cliPath, env);
  const loaderArg = options.tsxLoader ? formatWinCmdArg(options.tsxLoader, env) : undefined;
  const daemonArg = canUseRelativeDaemonDir
    ? { value: '', hasNonAscii: false }
    : (() => {
        const substituted = substituteWindowsEnvPrefix(options.daemonDir, env);
        const body = substituted.usesEnvVar ? substituted.value : substituted.value.replaceAll('%', '%%');
        return { value: body, hasNonAscii: HAS_NON_ASCII.test(body) };
      })();

  const needsUtf8CodePage = nodeArg.hasNonAscii || cliArg.hasNonAscii || Boolean(loaderArg?.hasNonAscii) || daemonArg.hasNonAscii;
  const lines = [
    '@echo off',
    'setlocal DisableDelayedExpansion'
  ];
  if (needsUtf8CodePage) {
    lines.push('chcp 65001 >nul 2>nul');
  }
  if (canUseRelativeDaemonDir) {
    lines.push(`if not defined ${DAEMON_DIR_ENV} (`);
    lines.push(`  for %%I in ("%~dp0..\\daemon") do set "${DAEMON_DIR_ENV}=%%~fI"`);
    lines.push(')');
  } else {
    lines.push(`if not defined ${DAEMON_DIR_ENV} set "${DAEMON_DIR_ENV}=${daemonArg.value}"`);
  }
  if (options.useElectronRunAsNode) {
    lines.push('set "ELECTRON_RUN_AS_NODE=1"');
  }
  const commandParts = [
    nodeArg.quoted,
    ...(loaderArg ? ['"--import"', loaderArg.quoted] : []),
    cliArg.quoted,
    '%*'
  ];
  lines.push(commandParts.join(' '));
  lines.push('exit /b %ERRORLEVEL%');
  return `${lines.join('\r\n')}\r\n`;
}

function writeFileAtomic(filePath: string, content: string, mode?: number): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const baseName = filePath.split(/[\\/]/).pop() ?? 'shim';
  const tempPath = join(dir, `.${baseName}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    writeFileSync(tempPath, content, { encoding: 'utf8', ...(mode !== undefined ? { mode } : {}) });
    if (mode !== undefined) {
      try { chmodSync(tempPath, mode); } catch { /* ignore on non-POSIX */ }
    }
    try {
      renameSync(tempPath, filePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
        writeFileSync(filePath, content, { encoding: 'utf8', ...(mode !== undefined ? { mode } : {}) });
        if (mode !== undefined) {
          try { chmodSync(filePath, mode); } catch { /* ignore */ }
        }
        try { rmSync(tempPath, { force: true }); } catch { /* ignore */ }
      } else {
        throw error;
      }
    }
  } catch (error) {
    try { rmSync(tempPath, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

export interface MaterializeDesktopCliShimOptions {
  shimDir: string;
  daemonDir: string;
  nodePath: string;
  cliPath: string;
  platform?: NodeJS.Platform;
  tsxLoader?: string;
  useElectronRunAsNode?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface DesktopCliBridgePaths {
  shimDir: string;
  daemonDir: string;
  commandName: 'agent-dock';
  shimPath: string;
  posixShimPath: string;
  windowsShimPath?: string;
  /** 注入给飞书群工具与跨平台提示词的绑定命令：Windows 走 PATH 中的 `agent-dock`，POSIX 走绝对 shim 路径避免被旧全局 CLI 遮蔽。 */
  boundCliCommand: string;
}

export function boundDesktopCliCommand(
  shimPath: string,
  platform: NodeJS.Platform = process.platform
): string {
  return platform === 'win32' ? 'agent-dock' : posixShellQuote(shimPath);
}

export function materializeDesktopCliShim(options: MaterializeDesktopCliShimOptions): DesktopCliBridgePaths {
  const platform = options.platform ?? process.platform;
  const pathApi = platform === 'win32' ? win32 : posix;
  mkdirSync(options.shimDir, { recursive: true, ...(platform !== 'win32' ? { mode: 0o700 } : {}) });
  mkdirSync(options.daemonDir, { recursive: true, ...(platform !== 'win32' ? { mode: 0o700 } : {}) });

  const posixShimPath = join(options.shimDir, 'agent-dock');
  if (platform === 'win32') {
    const windowsShimPath = join(options.shimDir, 'agent-dock.cmd');
    writeFileAtomic(windowsShimPath, renderWindowsCmdDesktopCliShim({
      nodePath: options.nodePath,
      cliPath: options.cliPath,
      daemonDir: options.daemonDir,
      shimDir: options.shimDir,
      tsxLoader: options.tsxLoader,
      useElectronRunAsNode: options.useElectronRunAsNode,
      env: options.env
    }));
    writeFileAtomic(posixShimPath, renderPosixDesktopCliShim({
      nodePath: options.nodePath,
      cliPath: options.cliPath,
      daemonDir: options.daemonDir,
      tsxLoader: options.tsxLoader,
      useElectronRunAsNode: options.useElectronRunAsNode,
      forWindowsGitBash: true
    }));
    return {
      shimDir: options.shimDir,
      daemonDir: options.daemonDir,
      commandName: 'agent-dock',
      shimPath: windowsShimPath,
      posixShimPath,
      windowsShimPath,
      boundCliCommand: boundDesktopCliCommand(pathApi.join(options.shimDir, 'agent-dock.cmd'), platform)
    };
  }

  writeFileAtomic(posixShimPath, renderPosixDesktopCliShim({
    nodePath: options.nodePath,
    cliPath: options.cliPath,
    daemonDir: options.daemonDir,
    tsxLoader: options.tsxLoader,
    useElectronRunAsNode: options.useElectronRunAsNode
  }), 0o755);

  return {
    shimDir: options.shimDir,
    daemonDir: options.daemonDir,
    commandName: 'agent-dock',
    shimPath: posixShimPath,
    posixShimPath,
    boundCliCommand: boundDesktopCliCommand(posixShimPath, platform)
  };
}

export function resolveDesktopDaemonDir(databasePath: string, env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env[DAEMON_DIR_ENV]?.trim();
  if (explicit) return resolve(explicit);
  return join(dirname(resolve(databasePath)), 'daemon');
}

export function resolveDesktopShimDir(databasePath: string, env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env[DESKTOP_SHIM_DIR_ENV]?.trim();
  if (explicit) return resolve(explicit);
  return join(dirname(resolve(databasePath)), 'bin');
}

export interface PublishDesktopRuntimeStateInput {
  daemonDir: string;
  cwd: string;
  database: string;
  host: string;
  port: number;
  address: string;
  boundAddress?: string;
  instanceId?: string;
  webConsoleUrl?: string;
  webAccessUrls?: AccessUrl[];
  logFile?: string;
  startedAt?: string;
  pid?: number;
  pointerEnabled?: boolean;
  home?: string;
}

export function publishDesktopRuntimeState(input: PublishDesktopRuntimeStateInput): { daemonDir: string; cleanup: () => void } {
  const pid = input.pid ?? process.pid;
  const startedAt = input.startedAt ?? new Date().toISOString();
  writePidFile(input.daemonDir, pid);
  writeState(input.daemonDir, {
    pid,
    ready: true,
    startedAt,
    cwd: input.cwd,
    database: input.database,
    host: input.host,
    port: input.port,
    address: input.address,
    ...(input.boundAddress ? { boundAddress: input.boundAddress } : {}),
    ...(input.instanceId ? { instanceId: input.instanceId } : {}),
    ...(input.webConsoleUrl ? { webConsoleUrl: input.webConsoleUrl } : {}),
    ...(input.webAccessUrls?.length ? { webAccessUrls: input.webAccessUrls } : {}),
    managedBy: 'desktop',
    ...(input.logFile ? { logFile: input.logFile } : {})
  });
  if (input.pointerEnabled !== false) {
    try {
      writeDesktopDaemonDir(input.daemonDir, input.home);
    } catch { /* non-fatal: pinned AGENTDOCK_DAEMON_DIR still works for all managed sessions */ }
  }
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      if (readDaemonStatus(input.daemonDir)?.pid === pid) {
        clearState(input.daemonDir);
      }
    } catch { /* best-effort */ }
  };
  return { daemonDir: input.daemonDir, cleanup };
}
