'use strict';

/**
 * Cross-platform CLI bridge & environment preparation for AgentDock Desktop.
 *
 * Keeps zero Electron dependency so every macOS & Windows path/shim/env helper
 * can be unit-tested directly under Vitest.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DAEMON_DIR_ENV = 'AGENTDOCK_DAEMON_DIR';
const DESKTOP_INSTANCE_ENV = 'AGENTDOCK_DESKTOP_INSTANCE';
const DESKTOP_SHIM_DIR_ENV = 'AGENTDOCK_DESKTOP_SHIM_DIR';
const DESKTOP_CLI_COMMAND_ENV = 'AGENTDOCK_DESKTOP_CLI_COMMAND';
const DESKTOP_LOG_FILE_ENV = 'AGENTDOCK_DESKTOP_LOG_FILE';
const DESKTOP_POINTER_ENABLED_ENV = 'AGENTDOCK_DESKTOP_POINTER_ENABLED';

const INHERITED_ENV_KEYS_TO_STRIP = [
  'AGENTDOCK_DAEMONIZED',
  'AGENTDOCK_DAEMON_CWD',
  'AGENTDOCK_DAEMON_STARTED_AT',
  'AGENTDOCK_DAEMON_DIR',
  'agentdock_session_id',
  'agentdock_database',
  'agentdock_group_tools_url',
  'agentdock_group_tools_token'
];

const HAS_NON_ASCII = /[^\x00-\x7f]/;

function pathModuleFor(platform = process.platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function posixShellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function isElectronExecutable(execPath, electronExecPath) {
  const candidate = String(execPath ?? '').trim();
  if (!candidate) return false;
  if (electronExecPath && candidate === electronExecPath) return true;
  const normalized = candidate.replaceAll('\\', '/');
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

function resolvePathEnvKey(env, platform = process.platform) {
  if (platform !== 'win32') return 'PATH';
  return Object.keys(env ?? {}).find(key => key.toUpperCase() === 'PATH') ?? 'PATH';
}

function readMergedPathValue(env, platform = process.platform) {
  if (!env) return '';
  if (platform !== 'win32') return String(env.PATH ?? '');
  const values = [];
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'PATH' && env[key]) values.push(String(env[key]));
  }
  return values.join(';');
}

function withPrependedPath(env, entries, platform = process.platform, appendEntries = []) {
  const pathKey = resolvePathEnvKey(env, platform);
  const pathDelimiter = platform === 'win32' ? ';' : ':';
  const next = { ...env };
  const inherited = [];

  if (platform === 'win32') {
    for (const key of Object.keys(next)) {
      if (key.toUpperCase() === 'PATH') {
        if (next[key]) inherited.push(String(next[key]));
        delete next[key];
      }
    }
  } else if (next[pathKey]) {
    inherited.push(String(next[pathKey]));
  }

  const seen = new Set();
  const merged = [];
  const push = raw => {
    for (const part of String(raw ?? '').split(pathDelimiter)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const dedupeKey = platform === 'win32' ? trimmed.toLowerCase() : trimmed;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      merged.push(trimmed);
    }
  };

  for (const entry of entries ?? []) push(entry);
  for (const existing of inherited) push(existing);
  for (const entry of appendEntries ?? []) push(entry);
  next[pathKey] = merged.join(pathDelimiter);
  return next;
}

/**
 * Build a clean cross-platform PATH for GUI-launched Desktop shells.
 *
 * - macOS / Linux: enriches minimal GUI PATH from the user's interactive login
 *   shell plus common Homebrew / Volta / Bun / Cargo / ~/.local/bin locations.
 * - Windows: never invokes `/bin/bash` and never injects Unix paths; merges
 *   case-insensitive `Path`/`PATH` entries with standard Windows user CLI dirs.
 */
function buildDesktopShellPath({
  env = process.env,
  platform = process.platform,
  home = os.homedir(),
  spawnSync,
  prependDirs = [],
  appendDirs = []
} = {}) {
  const pathApi = pathModuleFor(platform);
  const pathDelimiter = platform === 'win32' ? ';' : ':';
  const seen = new Set();
  const parts = [];
  const push = value => {
    for (const entry of String(value ?? '').split(pathDelimiter)) {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      const dedupeKey = platform === 'win32' ? trimmed.toLowerCase() : trimmed;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      parts.push(trimmed);
    }
  };

  for (const dir of prependDirs) push(dir);
  push(readMergedPathValue(env, platform));

  if (platform === 'win32') {
    const getEnvCaseInsensitive = name => {
      const key = Object.keys(env ?? {}).find(k => k.toLowerCase() === name.toLowerCase());
      return key ? String(env[key] ?? '').trim() : '';
    };
    const userProfile = getEnvCaseInsensitive('USERPROFILE') || home;
    const appData = getEnvCaseInsensitive('APPDATA') || (userProfile ? pathApi.join(userProfile, 'AppData', 'Roaming') : '');
    const localAppData = getEnvCaseInsensitive('LOCALAPPDATA') || (userProfile ? pathApi.join(userProfile, 'AppData', 'Local') : '');
    const programFiles = getEnvCaseInsensitive('ProgramFiles') || 'C:\\Program Files';
    const windowsExtra = [
      appData ? pathApi.join(appData, 'npm') : '',
      localAppData ? pathApi.join(localAppData, 'Volta', 'bin') : '',
      userProfile ? pathApi.join(userProfile, '.volta', 'bin') : '',
      userProfile ? pathApi.join(userProfile, '.bun', 'bin') : '',
      userProfile ? pathApi.join(userProfile, '.cargo', 'bin') : '',
      userProfile ? pathApi.join(userProfile, '.local', 'bin') : '',
      localAppData ? pathApi.join(localAppData, 'Programs', 'Git', 'cmd') : '',
      pathApi.join(programFiles, 'Git', 'cmd'),
      pathApi.join(programFiles, 'nodejs')
    ].filter(Boolean);
    for (const dir of windowsExtra) push(dir);
  } else {
    const shell = env.SHELL || (platform === 'darwin' ? '/bin/zsh' : '/bin/bash');
    if (typeof spawnSync === 'function') {
      try {
        // -i is intentional: nvm/volta are usually wired in .zshrc, which a
        // non-interactive login shell does not read. A timeout keeps a broken rc
        // file from blocking startup.
        const result = spawnSync(shell, ['-ilc', 'printf "__AGENTDOCK_PATH__%s" "$PATH"'], { encoding: 'utf8', timeout: 4_000 });
        const text = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
        const match = text.match(/__AGENTDOCK_PATH__([^\n]*)/);
        if (match) push(match[1]);
      } catch { /* keep the inherited PATH */ }
    }
    const unixExtra = [
      pathApi.join(home, '.local', 'bin'),
      pathApi.join(home, '.volta', 'bin'),
      pathApi.join(home, '.bun', 'bin'),
      pathApi.join(home, '.cargo', 'bin'),
      pathApi.join(home, '.npm-global', 'bin'),
      '/opt/homebrew/bin',
      '/opt/homebrew/sbin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin'
    ];
    for (const dir of unixExtra) push(dir);
  }

  for (const dir of appendDirs) push(dir);
  return parts.join(pathDelimiter);
}

function resolveDesktopRuntimeBinary({
  isPackaged,
  resourcesPath,
  repoRoot,
  platform = process.platform,
  env = process.env,
  electronExecPath = process.execPath,
  checkedBinary,
  findSystemNode
}) {
  const pathApi = pathModuleFor(platform);
  const nodeName = platform === 'win32' ? 'node.exe' : 'node';
  const check = typeof checkedBinary === 'function' ? checkedBinary : () => false;

  if (isPackaged) {
    const cli = pathApi.join(resourcesPath, 'agentdock', 'dist', 'cli.js');
    const bundledNode = pathApi.join(resourcesPath, 'node-runtime', nodeName);
    if (check(bundledNode)) {
      return { cli, node: bundledNode, useElectronRunAsNode: false };
    }
    if (electronExecPath && check(electronExecPath)) {
      return { cli, node: electronExecPath, useElectronRunAsNode: true };
    }
    return { cli, node: bundledNode, useElectronRunAsNode: false };
  }

  const cli = (env.AGENTDOCK_DESKTOP_CLI && env.AGENTDOCK_DESKTOP_CLI.trim())
    || pathApi.join(repoRoot, 'apps', 'server', 'dist', 'cli.js');
  const overrideNode = env.AGENTDOCK_DESKTOP_NODE && env.AGENTDOCK_DESKTOP_NODE.trim();
  if (overrideNode) {
    return {
      cli,
      node: overrideNode,
      useElectronRunAsNode: isElectronExecutable(overrideNode, electronExecPath)
    };
  }
  const systemNode = typeof findSystemNode === 'function' ? findSystemNode() : undefined;
  if (systemNode && check(systemNode)) {
    return {
      cli,
      node: systemNode,
      useElectronRunAsNode: isElectronExecutable(systemNode, electronExecPath)
    };
  }
  if (electronExecPath && check(electronExecPath)) {
    return { cli, node: electronExecPath, useElectronRunAsNode: true };
  }
  return { cli, node: systemNode || nodeName, useElectronRunAsNode: false };
}

function normalizeWinPathForCompare(rawPath) {
  return path.win32.resolve(String(rawPath).replaceAll('/', '\\')).replace(/\\+$/, '').toLowerCase();
}

function substituteWindowsEnvPrefix(rawPath, env) {
  const normalized = String(rawPath).replaceAll('/', '\\');
  if (!HAS_NON_ASCII.test(normalized)) {
    return { value: normalized, usesEnvVar: false };
  }
  const candidates = ['LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'ProgramFiles', 'ProgramFiles(x86)'];
  const lower = normalized.toLowerCase();
  for (const varName of candidates) {
    const actualKey = Object.keys(env ?? {}).find(key => key.toLowerCase() === varName.toLowerCase());
    const prefixRaw = actualKey ? String(env[actualKey] ?? '').trim() : '';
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

function formatWinCmdArg(rawPath, env) {
  const substituted = substituteWindowsEnvPrefix(rawPath, env);
  const body = substituted.usesEnvVar ? substituted.value : substituted.value.replaceAll('%', '%%');
  return {
    quoted: `"${body}"`,
    hasNonAscii: HAS_NON_ASCII.test(body)
  };
}

function renderPosixCliShim({
  nodePath,
  cliPath,
  daemonDir,
  useElectronRunAsNode = false,
  forWindowsGitBash = false
}) {
  const effectiveNode = forWindowsGitBash ? String(nodePath).replaceAll('\\', '/') : nodePath;
  const effectiveCli = forWindowsGitBash ? String(cliPath).replaceAll('\\', '/') : cliPath;
  const lines = [
    '#!/bin/sh',
    '# Managed by AgentDock Desktop CLI Bridge (auto-generated; do not edit)',
    'if [ -z "${AGENTDOCK_DAEMON_DIR:-}" ]; then',
    `  export ${DAEMON_DIR_ENV}=${posixShellQuote(daemonDir)}`,
    'fi'
  ];
  if (useElectronRunAsNode) {
    lines.push('export ELECTRON_RUN_AS_NODE=1');
  }
  lines.push(`exec ${posixShellQuote(effectiveNode)} ${posixShellQuote(effectiveCli)} "$@"`);
  return `${lines.join('\n')}\n`;
}

function renderWindowsCmdCliShim({
  nodePath,
  cliPath,
  daemonDir,
  shimDir,
  useElectronRunAsNode = false,
  env = process.env
}) {
  const normalizedDaemon = normalizeWinPathForCompare(daemonDir);
  const relativeSiblingDaemon = shimDir
    ? normalizeWinPathForCompare(path.win32.join(shimDir, '..', 'daemon'))
    : undefined;
  const canUseRelativeDaemonDir = Boolean(relativeSiblingDaemon && normalizedDaemon === relativeSiblingDaemon);

  const nodeArg = formatWinCmdArg(nodePath, env);
  const cliArg = formatWinCmdArg(cliPath, env);
  const daemonArg = canUseRelativeDaemonDir
    ? { value: '', hasNonAscii: false }
    : (() => {
        const substituted = substituteWindowsEnvPrefix(daemonDir, env);
        const body = substituted.usesEnvVar ? substituted.value : substituted.value.replaceAll('%', '%%');
        return { value: body, hasNonAscii: HAS_NON_ASCII.test(body) };
      })();

  const needsUtf8CodePage = nodeArg.hasNonAscii || cliArg.hasNonAscii || daemonArg.hasNonAscii;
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
  if (useElectronRunAsNode) {
    lines.push('set "ELECTRON_RUN_AS_NODE=1"');
  }
  lines.push(`${nodeArg.quoted} ${cliArg.quoted} %*`);
  lines.push('exit /b %ERRORLEVEL%');
  return `${lines.join('\r\n')}\r\n`;
}

function writeFileAtomic(filePath, content, mode) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const baseName = filePath.split(/[\\/]/).pop() ?? 'shim';
  const tempPath = path.join(dir, `.${baseName}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tempPath, content, { encoding: 'utf8', ...(mode !== undefined ? { mode } : {}) });
    if (mode !== undefined) {
      try { fs.chmodSync(tempPath, mode); } catch { /* ignore on non-POSIX */ }
    }
    try {
      fs.renameSync(tempPath, filePath);
    } catch (error) {
      const code = error && error.code;
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
        fs.writeFileSync(filePath, content, { encoding: 'utf8', ...(mode !== undefined ? { mode } : {}) });
        if (mode !== undefined) {
          try { fs.chmodSync(filePath, mode); } catch { /* ignore */ }
        }
        try { fs.rmSync(tempPath, { force: true }); } catch { /* ignore */ }
      } else {
        throw error;
      }
    }
  } catch (error) {
    try { fs.rmSync(tempPath, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

function materializeDesktopCliBridge({
  dataDir,
  nodePath,
  cliPath,
  platform = process.platform,
  useElectronRunAsNode = false,
  env = process.env
}) {
  const shimDir = path.join(dataDir, 'bin');
  const daemonDir = path.join(dataDir, 'daemon');
  fs.mkdirSync(shimDir, { recursive: true, ...(platform !== 'win32' ? { mode: 0o700 } : {}) });
  fs.mkdirSync(daemonDir, { recursive: true, ...(platform !== 'win32' ? { mode: 0o700 } : {}) });

  const posixShimPath = path.join(shimDir, 'agent-dock');
  if (platform === 'win32') {
    const windowsShimPath = path.join(shimDir, 'agent-dock.cmd');
    writeFileAtomic(windowsShimPath, renderWindowsCmdCliShim({
      nodePath,
      cliPath,
      daemonDir,
      shimDir,
      useElectronRunAsNode,
      env
    }));
    writeFileAtomic(posixShimPath, renderPosixCliShim({
      nodePath,
      cliPath,
      daemonDir,
      useElectronRunAsNode,
      forWindowsGitBash: true
    }));
    return {
      shimDir,
      daemonDir,
      commandName: 'agent-dock',
      shimPath: windowsShimPath,
      posixShimPath,
      windowsShimPath,
      boundCliCommand: 'agent-dock'
    };
  }

  writeFileAtomic(posixShimPath, renderPosixCliShim({
    nodePath,
    cliPath,
    daemonDir,
    useElectronRunAsNode
  }), 0o755);

  return {
    shimDir,
    daemonDir,
    commandName: 'agent-dock',
    shimPath: posixShimPath,
    posixShimPath,
    boundCliCommand: posixShellQuote(posixShimPath)
  };
}

function buildDesktopServerEnv({
  baseEnv = process.env,
  platform = process.platform,
  home = os.homedir(),
  bridge,
  nodePath,
  instanceToken,
  logPath,
  isolatedProfile = false,
  useElectronRunAsNode = false,
  shellPathValue
}) {
  const pathApi = pathModuleFor(platform);
  const next = { ...baseEnv };
  for (const key of INHERITED_ENV_KEYS_TO_STRIP) {
    delete next[key];
  }

  const fallbackNodeDir = !useElectronRunAsNode && nodePath && (nodePath.includes('/') || nodePath.includes('\\'))
    ? [pathApi.dirname(nodePath)]
    : [];
  const basePathEnv = shellPathValue !== undefined
    ? { ...next, [resolvePathEnvKey(next, platform)]: shellPathValue }
    : next;
  const withPath = withPrependedPath(basePathEnv, [bridge.shimDir], platform, fallbackNodeDir);

  withPath.AGENTDOCK_WEB_AUTH = 'on';
  withPath[DESKTOP_INSTANCE_ENV] = instanceToken;
  withPath[DAEMON_DIR_ENV] = bridge.daemonDir;
  withPath[DESKTOP_SHIM_DIR_ENV] = bridge.shimDir;
  withPath[DESKTOP_CLI_COMMAND_ENV] = bridge.boundCliCommand;
  withPath[DESKTOP_POINTER_ENABLED_ENV] = isolatedProfile ? '0' : '1';
  if (logPath) withPath[DESKTOP_LOG_FILE_ENV] = logPath;
  if (useElectronRunAsNode) {
    withPath.ELECTRON_RUN_AS_NODE = '1';
  }
  return withPath;
}

function clearDesktopDaemonStateIfOwned(daemonDir, pid) {
  if (!daemonDir) return;
  const stateFile = path.join(daemonDir, 'agentdock.state.json');
  const pidFile = path.join(daemonDir, 'agentdock.pid');
  try {
    if (pid !== undefined) {
      const raw = fs.readFileSync(stateFile, 'utf8').trim();
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed && parsed.pid && parsed.pid !== pid) return;
    }
  } catch {
    if (pid !== undefined) return;
  }
  try { fs.writeFileSync(stateFile, '', 'utf8'); } catch { /* ignore */ }
  try { fs.writeFileSync(pidFile, '', 'utf8'); } catch { /* ignore */ }
}

module.exports = {
  DAEMON_DIR_ENV,
  DESKTOP_INSTANCE_ENV,
  DESKTOP_SHIM_DIR_ENV,
  DESKTOP_CLI_COMMAND_ENV,
  DESKTOP_LOG_FILE_ENV,
  DESKTOP_POINTER_ENABLED_ENV,
  posixShellQuote,
  isElectronExecutable,
  resolvePathEnvKey,
  withPrependedPath,
  buildDesktopShellPath,
  resolveDesktopRuntimeBinary,
  renderPosixCliShim,
  renderWindowsCmdCliShim,
  writeFileAtomic,
  materializeDesktopCliBridge,
  buildDesktopServerEnv,
  clearDesktopDaemonStateIfOwned
};
