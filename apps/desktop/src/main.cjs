'use strict';

/**
 * AgentDock desktop shell.
 *
 * The renderer is the exact same web UI the daemon serves; this process only
 * owns lifecycle: pick a stable local port, start the bundled daemon with a
 * database under the app's userData directory, wait for /health, then load the
 * page. Closing the shell stops the daemon (and every agent process below it).
 *
 * Deliberately Electron rather than Tauri: the server ships a Node/TypeScript
 * bundle with native modules (better-sqlite3, node-pty) and spawns agent CLIs;
 * bundling a Node runtime is table stakes here, while Tauri would still need a
 * sidecar Node and an extra IPC layer. Electron also gives us cross-platform
 * installers and code-signing hooks in electron-builder with no extra work.
 */

const { app, BrowserWindow, Menu, Notification, clipboard, dialog, ipcMain, shell, screen } = require('electron');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createUpdaterController } = require('./updater.cjs');
const {
  buildDesktopServerEnv,
  buildDesktopShellPath,
  clearDesktopDaemonStateIfOwned,
  materializeDesktopCliBridge,
  resolveDesktopRuntimeBinary,
  resolvePathEnvKey
} = require('./cli-bridge.cjs');

const APP_NAME = 'AgentDock';
const APP_ID = 'com.agentdock.desktop';
const DEFAULT_PORT = 4310;
const FALLBACK_PORTS = [4321, 4311, 4312, 4337];
const STARTUP_TIMEOUT_MS = 45_000;
const SHUTDOWN_GRACE_MS = 5_000;
const LOG_MAX_BYTES = 5 * 1024 * 1024;

app.setName(APP_NAME);
if (process.platform === 'win32') app.setAppUserModelId(APP_ID);

// Test/smoke runs need an isolated profile: the installed AgentDock is usually
// running, and Electron's single-instance lock and SQLite database are scoped
// to userData. Set it before requestSingleInstanceLock() below.
if (process.env.AGENTDOCK_DESKTOP_USER_DATA?.trim()) {
  app.setPath('userData', path.resolve(process.env.AGENTDOCK_DESKTOP_USER_DATA.trim()));
}

const state = {
  window: null,
  child: null,
  baseUrl: null,
  port: null,
  logStream: null,
  logPath: null,
  dataDir: null,
  daemonDir: null,
  shimDir: null,
  quitting: false,
  restarting: false,
  starting: null,
  installingUpdate: false,
  updater: null,
  recentLog: [],
  activeNotifications: new Map()
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function userDataPath(...parts) {
  return path.join(app.getPath('userData'), ...parts);
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJson(file, value) {
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value, null, 2)); } catch { /* non-fatal */ }
}

/** GUI-launched apps get a minimal PATH; agents live in Homebrew / nvm / Volta / ~/.local/bin (macOS) or AppData/npm / Volta (Windows). */
function shellPath() {
  return buildDesktopShellPath({
    env: process.env,
    platform: process.platform,
    home: app.getPath('home'),
    spawnSync
  });
}

const PATH = shellPath();

function resolveServerPaths() {
  return resolveDesktopRuntimeBinary({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    repoRoot: path.resolve(__dirname, '..', '..', '..'),
    platform: process.platform,
    env: process.env,
    electronExecPath: process.execPath,
    checkedBinary,
    findSystemNode
  });
}

function findSystemNode() {
  try {
    const envWithPath = { ...process.env, [resolvePathEnvKey(process.env, process.platform)]: PATH };
    const result = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['node'], { encoding: 'utf8', env: envWithPath, windowsHide: true });
    const first = (result.stdout ?? '').split(/\r?\n/).map(line => line.trim()).find(Boolean);
    if (first) return first;
  } catch { /* fall through */ }
  const home = os.homedir();
  const candidates = process.platform === 'win32'
    ? [
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'),
        path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Volta', 'bin', 'node.exe')
      ]
    : [
        '/opt/homebrew/bin/node',
        '/usr/local/bin/node',
        path.join(home, '.volta', 'bin', 'node'),
        path.join(home, '.local', 'bin', 'node')
      ];
  if (process.platform !== 'win32') {
    try {
      const nvm = path.join(home, '.nvm', 'versions', 'node');
      for (const version of fs.readdirSync(nvm).sort().reverse()) candidates.push(path.join(nvm, version, 'bin', 'node'));
    } catch { /* no nvm */ }
  }
  for (const candidate of candidates) {
    try { fs.accessSync(candidate, fs.constants.X_OK); return candidate; } catch { /* next */ }
  }
  return 'node';
}

function checkedBinary(file) {
  try { fs.accessSync(file, fs.constants.X_OK); return true; } catch { return false; }
}

function log(line) {
  const entry = `[${new Date().toISOString()}] ${line}`;
  state.recentLog.push(entry);
  if (state.recentLog.length > 120) state.recentLog.shift();
  try { state.logStream?.write(`${entry}\n`); } catch { /* logging must never crash the shell */ }
  if (!app.isPackaged) console.log(entry);
}

function logTail(limit = 20) {
  return state.recentLog.slice(-limit).join('\n');
}

function numberEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

const unsupportedUpdateState = () => ({
  phase: 'unsupported',
  currentVersion: app.getVersion(),
  percent: 0,
  transferred: 0,
  total: 0,
  bytesPerSecond: 0,
  error: '当前构建不支持应用内更新'
});

function broadcastUpdateState(next) {
  const win = state.window;
  if (!win || win.isDestroyed()) return;
  try {
    win.webContents.send('agentdock:desktop-update:state', next);
  } catch {
    // The window can close between the check and the send; the next snapshot
    // is fetched by the renderer on load.
  }
}

/**
 * Wire electron-updater.
 *
 * Packaged builds read app-update.yml generated by electron-builder (GitHub
 * provider). Dev builds only enable the updater when AGENTDOCK_DESKTOP_UPDATE_URL
 * points at a mock generic feed, which is how the smoke tests exercise the real
 * download/progress path without publishing a release.
 */
function setUpdater() {
  const feedUrl = process.env.AGENTDOCK_DESKTOP_UPDATE_URL?.trim();
  if (!app.isPackaged && !feedUrl) {
    state.updater = createUpdaterController({ app, updater: null, log });
    return;
  }

  const { autoUpdater } = require('electron-updater');
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.logger = {
    info: message => log(`[updater] ${message}`),
    warn: message => log(`[updater:warn] ${message}`),
    error: message => log(`[updater:error] ${message}`),
    debug: message => {
      if (process.env.AGENTDOCK_DESKTOP_UPDATE_DEBUG === '1') return log(`[updater:debug] ${message}`);
      return undefined;
    }
  };
  if (!app.isPackaged) {
    // electron-updater refuses to check in dev unless forced; the update config
    // is dev-app-update.yml in the app directory (created by the smoke script).
    autoUpdater.forceDevUpdateConfig = true;
    if (feedUrl) autoUpdater.setFeedURL({ provider: 'generic', url: feedUrl });
  }

  state.updater = createUpdaterController({
    app,
    updater: autoUpdater,
    log,
    emit: broadcastUpdateState,
    autoDownloadOnAvailable: process.env.AGENTDOCK_DESKTOP_UPDATE_AUTO_DOWNLOAD === '1',
    firstCheckDelayMs: numberEnv('AGENTDOCK_DESKTOP_UPDATE_CHECK_DELAY_MS', 20_000),
    beforeInstall: async () => {
      // Mark first: stopDaemon() makes the child exit, and handleDaemonExit()
      // must not show the "service stopped" dialog during an update install.
      state.installingUpdate = true;
      await stopDaemon();
    },
    onInstallError: () => {
      state.installingUpdate = false;
    }
  });
  state.updater.start();
}

function registerUpdateIpc() {
  ipcMain.handle('agentdock:desktop-update:get', () => state.updater?.snapshot() ?? unsupportedUpdateState());
  ipcMain.handle('agentdock:desktop-update:check', () => state.updater?.check() ?? unsupportedUpdateState());
  ipcMain.handle('agentdock:desktop-update:download', () => state.updater?.download() ?? unsupportedUpdateState());
  ipcMain.handle('agentdock:desktop-update:install', () => {
    if (!state.updater) return Promise.reject(new Error('当前构建不支持应用内更新'));
    return state.updater.install();
  });
}

/** 手机扫码要连到这台电脑，服务就不能只绑回环；默认关闭，由用户在「在手机上打开」里显式开启。 */
function lanAccessEnabled() {
  return readJson(userDataPath('settings.json'), {}).lanAccess === true;
}

function networkState() {
  return { lanAccess: lanAccessEnabled(), ...(state.port ? { port: state.port } : {}) };
}

function registerNetworkIpc() {
  ipcMain.handle('agentdock:desktop-network:get', () => networkState());
  ipcMain.handle('agentdock:desktop-network:set-lan-access', (_event, enabled) => {
    if (typeof enabled !== 'boolean') throw new Error('enabled 必须是布尔值');
    const saved = readJson(userDataPath('settings.json'), {});
    const changed = (saved.lanAccess === true) !== enabled;
    writeJson(userDataPath('settings.json'), { ...saved, lanAccess: enabled, updatedAt: new Date().toISOString() });
    // 先让 IPC 回复送达渲染进程（界面能显示「正在重启」），再重启子进程并重新加载窗口。
    if (changed) setTimeout(() => { void restartService(); }, 300);
    return { lanAccess: enabled, ...(state.port ? { port: state.port } : {}) };
  });
}

/**
 * 导入项目用的系统目录选择器。只有 macOS 桌面壳提供；浏览器、Windows、Linux
 * 继续用网页里的「手输绝对路径」。这里只把选中的路径交回渲染进程，登记动作
 * 仍由网页调用 daemon 的 /api/projects 完成，壳本身不写数据库、不执行命令。
 */
function registerProjectIpc() {
  ipcMain.handle('agentdock:desktop-projects:pick-directory', async () => {
    if (process.platform !== 'darwin') return { supported: false, canceled: true };
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    const options = { title: '选择项目文件夹', properties: ['openDirectory', 'createDirectory'] };
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    return { supported: true, canceled: result.canceled, path: result.filePaths[0] };
  });
}

function isMainWindowFocused() {
  const win = state.window;
  return Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() && win.isFocused());
}

function focusMainWindow() {
  const win = state.window;
  if (!win || win.isDestroyed()) return null;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  return win;
}

function setDesktopBadgeCount(rawCount) {
  const count = Number.isFinite(Number(rawCount)) ? Math.max(0, Math.min(99, Math.floor(Number(rawCount)))) : 0;
  try {
    if (process.platform === 'darwin') {
      app.setBadgeCount(count);
    } else if (process.platform === 'win32' && state.window && !state.window.isDestroyed()) {
      if (count === 0) state.window.flashFrame(false);
    }
  } catch { /* non-fatal */ }
  return count;
}

function broadcastWindowFocus(focused) {
  const win = state.window;
  if (!win || win.isDestroyed()) return;
  try {
    win.webContents.send('agentdock:desktop-notification:focus', { focused: Boolean(focused) });
  } catch { /* window closed between check and send */ }
}

function registerClipboardIpc() {
  ipcMain.handle('agentdock:desktop-clipboard:paste', event => {
    if (!event.sender.isDestroyed()) event.sender.paste();
    return true;
  });

  ipcMain.handle('agentdock:desktop-clipboard:paste-plain-text', event => {
    if (!event.sender.isDestroyed()) event.sender.pasteAndMatchStyle();
    return true;
  });

  ipcMain.handle('agentdock:desktop-clipboard:read-text', () => clipboard.readText());
}

function registerNotificationIpc() {
  ipcMain.handle('agentdock:desktop-notification:capabilities', () => ({
    supported: typeof Notification?.isSupported === 'function' ? Notification.isSupported() : false,
    platform: process.platform,
    appId: APP_ID
  }));

  ipcMain.handle('agentdock:desktop-notification:is-focused', () => isMainWindowFocused());

  ipcMain.handle('agentdock:desktop-notification:set-badge', (_event, count) => ({
    count: setDesktopBadgeCount(count)
  }));

  ipcMain.handle('agentdock:desktop-notification:show', (_event, payload = {}) => {
    const supported = typeof Notification?.isSupported === 'function' ? Notification.isSupported() : false;
    if (!supported) return { shown: false, reason: '系统不支持原生通知' };
    const id = typeof payload.id === 'string' && payload.id.trim() ? payload.id.trim() : crypto.randomUUID();
    const sessionId = typeof payload.sessionId === 'string' && payload.sessionId.trim() ? payload.sessionId.trim() : undefined;
    const title = typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim() : APP_NAME;
    const body = typeof payload.body === 'string' ? payload.body.trim() : '';
    const urgency = payload.urgency === 'critical' || payload.urgency === 'low' ? payload.urgency : 'normal';
    const silent = payload.silent === true;
    const bounce = payload.bounce !== false;
    const iconPath = path.join(__dirname, '..', 'build', 'icon.png');
    try {
      const notification = new Notification({
        title,
        body,
        silent,
        ...(fs.existsSync(iconPath) ? { icon: iconPath } : {}),
        ...(process.platform === 'linux' ? { urgency } : {})
      });
      // 保留引用直到关闭或点击，避免 V8 提前 GC 导致点击回调失效。
      state.activeNotifications.set(id, notification);
      const cleanup = () => state.activeNotifications.delete(id);
      notification.once('close', cleanup);
      notification.once('failed', cleanup);
      notification.once('click', () => {
        cleanup();
        const win = focusMainWindow();
        if (win && sessionId) {
          try {
            win.webContents.send('agentdock:desktop-notification:click', { id, sessionId });
          } catch { /* ignore */ }
        }
      });
      notification.show();

      if (!isMainWindowFocused()) {
        if (bounce) {
          try {
            if (process.platform === 'darwin') {
              app.dock?.bounce(urgency === 'critical' ? 'critical' : 'informational');
            } else if (process.platform === 'win32' && state.window && !state.window.isDestroyed()) {
              state.window.flashFrame(true);
            }
          } catch { /* non-fatal */ }
        }
        if (typeof payload.badgeCount === 'number') {
          setDesktopBadgeCount(payload.badgeCount);
        }
      }
      return { shown: true, id };
    } catch (error) {
      return { shown: false, reason: error instanceof Error ? error.message : String(error) };
    }
  });
}

async function checkUpdatesFromMenu() {
  if (!state.updater) return;
  const next = await state.updater.check();
  if (next.phase === 'available') {
    // The sidebar banner is the progress surface; keep the menu action quiet.
    const result = await dialog.showMessageBox({
      type: 'info',
      title: `${APP_NAME} 发现新版本`,
      message: `新版本 ${next.latestVersion} 可用`,
      detail: '可在设置菜单里下载并安装。',
      buttons: ['好'],
      defaultId: 0
    });
    void result;
    return;
  }
  if (next.phase === 'idle') {
    await dialog.showMessageBox({
      type: 'info',
      title: `${APP_NAME} 已是最新版本`,
      message: `当前版本 ${next.currentVersion}`,
      buttons: ['好'],
      defaultId: 0
    });
    return;
  }
  if (next.phase === 'error') {
    await dialog.showMessageBox({
      type: 'error',
      title: `${APP_NAME} 检查更新失败`,
      message: next.error ?? '未知错误',
      buttons: ['好'],
      defaultId: 0
    });
  }
}

function prepareLog() {
  const file = userDataPath('logs', 'daemon.log');
  state.logPath = file;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      if (fs.statSync(file).size > LOG_MAX_BYTES) fs.renameSync(file, `${file}.1`);
    } catch { /* first run */ }
    state.logStream = fs.createWriteStream(file, { flags: 'a' });
  } catch { state.logStream = null; }
}

function tryListen(port) {
  return new Promise(resolve => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolve(undefined));
    server.listen(port, '127.0.0.1', () => {
      const actual = server.address()?.port;
      server.close(() => resolve(typeof actual === 'number' ? actual : undefined));
    });
  });
}

/**
 * A bind test alone is not enough on macOS: a daemon listening on `*:4310`
 * (IPv6 wildcard) can coexist with a socket bound to `127.0.0.1:4310`, and the
 * kernel may still route loopback clients to the wildcard listener. Probe with
 * a real connect first, so we never pick a port that something already serves.
 */
function portHasListener(port) {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let settled = false;
    const done = value => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(400, () => done(true));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

async function choosePort(exclude = new Set()) {
  const saved = readJson(userDataPath('settings.json'), {});
  const candidates = [...new Set([Number(saved.port), DEFAULT_PORT, ...FALLBACK_PORTS].filter(port => Number.isInteger(port) && port > 0 && port < 65536 && !exclude.has(port)))];
  for (const candidate of candidates) {
    if (await portHasListener(candidate)) continue;
    const free = await tryListen(candidate);
    if (free !== undefined) return free;
  }
  return await tryListen(0) ?? DEFAULT_PORT;
}

function instanceCheck(port, token, timeoutMs = 1_200) {
  return new Promise(resolve => {
    const request = http.get({ host: '127.0.0.1', port, path: '/api/desktop/instance', timeout: timeoutMs }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { if (body.length < 4_096) body += chunk; });
      response.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          resolve(response.statusCode === 200 && parsed.token === token);
        } catch { resolve(false); }
      });
    });
    request.on('timeout', () => { request.destroy(); resolve(false); });
    request.on('error', () => resolve(false));
  });
}

async function waitForInstance(port, token, child, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (state.quitting) return false;
    if (child && child.exitCode !== null) return false;
    if (await instanceCheck(port, token)) return true;
    await sleep(150);
  }
  return false;
}

function baseUrlFor(port) {
  return `http://127.0.0.1:${port}`;
}

async function startDaemon() {
  if (state.starting) return state.starting;
  state.starting = (async () => {
    const { cli, node, useElectronRunAsNode } = resolveServerPaths();
    if (!fs.existsSync(cli)) {
      throw new Error(
        app.isPackaged
          ? `找不到内置服务端入口：${cli}\n安装包可能不完整，请重新下载安装。`
          : `找不到服务端入口：${cli}\n请先运行 pnpm build。`
      );
    }
    if (!checkedBinary(node)) throw new Error(`Node 运行时不可用：${node}`);

    const dataDir = state.dataDir ?? userDataPath('data');
    const database = path.join(dataDir, 'agentdock.db');
    const cwd = process.env.AGENTDOCK_DESKTOP_CWD || app.getPath('home');
    fs.mkdirSync(dataDir, { recursive: true });
    const bridge = materializeDesktopCliBridge({
      dataDir,
      nodePath: node,
      cliPath: cli,
      platform: process.platform,
      useElectronRunAsNode,
      env: process.env
    });
    state.daemonDir = bridge.daemonDir;
    state.shimDir = bridge.shimDir;
    const isolatedProfile = Boolean(process.env.AGENTDOCK_DESKTOP_USER_DATA?.trim());
    log(`数据目录：${dataDir}`);
    log(`CLI 桥接目录：${bridge.shimDir}（状态目录：${bridge.daemonDir}）`);

    const tried = new Set();
    let lastError = '';
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (state.quitting) throw new Error('应用正在退出');
      const port = await choosePort(tried);
      tried.add(port);
      const instanceToken = crypto.randomUUID();
      const lanAccess = lanAccessEnabled();
      clearDesktopDaemonStateIfOwned(bridge.daemonDir);
      // 默认只监听回环，但访问防护始终开启：本机窗口来自回环，会被自动补发 master
      // 凭证，不出现登录框；同时这层门也挡住了本机浏览器里其他网页借回环发起的
      // CSRF/DNS-rebinding 请求。开启「局域网访问」只改变监听面（--host 0.0.0.0），
      // 不改变鉴权；手机扫码拿到的是会话级令牌，局域网匿名请求一律 401。
      const args = lanAccess
        ? [cli, '--host', '0.0.0.0', '--port', String(port), '--database', database, '--cwd', cwd]
        : [cli, '--local-only', '--port', String(port), '--database', database, '--cwd', cwd];
      log(`启动服务（第 ${attempt} 次，端口 ${port}，局域网访问${lanAccess ? '开启' : '关闭'}）：${node} ${args.map(arg => (/\s/.test(arg) ? JSON.stringify(arg) : arg)).join(' ')}`);

      const serverEnv = buildDesktopServerEnv({
        baseEnv: process.env,
        platform: process.platform,
        home: app.getPath('home'),
        bridge,
        nodePath: node,
        instanceToken,
        logPath: state.logPath,
        isolatedProfile,
        useElectronRunAsNode,
        shellPathValue: PATH
      });
      const child = spawn(node, args, {
        cwd: app.isPackaged ? dataDir : path.dirname(cli),
        env: serverEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        // Own process group on Unix so quit can terminate the server *and* the
        // agent CLIs it spawned with one signal.
        detached: process.platform !== 'win32'
      });
      state.child = child;
      state.port = port;
      state.baseUrl = baseUrlFor(port);

      child.stdout?.on('data', chunk => {
        for (const line of String(chunk).split(/\r?\n/)) if (line.trim()) log(`[server] ${line}`);
      });
      child.stderr?.on('data', chunk => {
        for (const line of String(chunk).split(/\r?\n/)) if (line.trim()) log(`[server:err] ${line}`);
      });
      child.once('error', error => log(`服务进程错误：${error.message}`));
      child.once('exit', (code, signal) => {
        log(`服务进程退出：code=${code ?? 'null'} signal=${signal ?? 'null'}`);
        clearDesktopDaemonStateIfOwned(bridge.daemonDir, child.pid);
        if (state.child === child) state.child = null;
        // During startup the boot/restart path owns the error dialog; showing one
        // here as well would stack two dialogs for the same exit.
        if (state.quitting || state.restarting || state.starting || state.installingUpdate) return;
        void handleDaemonExit(code, signal);
      });

      const ready = await waitForInstance(port, instanceToken, child, STARTUP_TIMEOUT_MS);
      if (ready) {
        writeJson(userDataPath('settings.json'), { ...readJson(userDataPath('settings.json'), {}), port, updatedAt: new Date().toISOString() });
        log(`服务就绪：${state.baseUrl}`);
        return state.baseUrl;
      }

      lastError = `端口 ${port} 未等到本次启动的服务实例（进程${child.exitCode === null ? '仍在运行但端口不接受请求' : `已退出，code=${child.exitCode}`}）`;
      log(`${lastError}，重试`);
      await stopDaemon({ forRestart: true });
    }
    throw new Error(`本地服务在 ${Math.round(STARTUP_TIMEOUT_MS / 1000)} 秒内未就绪。\n${lastError}\n\n最近的日志：\n${logTail(14)}`);
  })().finally(() => { state.starting = null; });
  return state.starting;
}

function killChildTree(child, signal) {
  if (!child || child.exitCode !== null) return;
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    else process.kill(-child.pid, signal);
  } catch {
    try { child.kill(signal); } catch { /* already gone */ }
  }
}

async function stopDaemon({ forRestart = false } = {}) {
  if (forRestart) state.restarting = true;
  const child = state.child;
  state.child = null;
  if (!child || child.exitCode !== null) {
    if (forRestart) state.restarting = false;
    return;
  }
  const exited = new Promise(resolve => {
    if (child.exitCode !== null) return resolve(true);
    child.once('exit', () => resolve(true));
    setTimeout(() => resolve(false), SHUTDOWN_GRACE_MS).unref?.();
  });
  killChildTree(child, 'SIGTERM');
  if (!(await exited)) killChildTree(child, 'SIGKILL');
  clearDesktopDaemonStateIfOwned(state.daemonDir, child.pid);
  if (forRestart) state.restarting = false;
}

async function handleDaemonExit(code, signal) {
  if (state.quitting) return;
  const result = await dialog.showMessageBox({
    type: 'error',
    title: `${APP_NAME} 服务已停止`,
    message: '本地 AgentDock 服务意外退出。',
    detail: `code=${code ?? 'null'} signal=${signal ?? 'null'}\n日志：${state.logPath}\n\n${logTail(8)}`,
    buttons: ['重启服务', '退出'],
    defaultId: 0,
    cancelId: 1
  });
  if (result.response === 0) void restartService();
  else app.quit();
}

function splashLogoMarkup() {
  try {
    const iconPath = path.join(__dirname, '..', 'build', 'icon.png');
    const base64 = fs.readFileSync(iconPath).toString('base64');
    return `<img class="logo" src="data:image/png;base64,${base64}" alt="${APP_NAME}"/>`;
  } catch {
    return `<div class="logo logo-fallback" aria-hidden="true">A</div>`;
  }
}

function splashHtml() {
  return `<!doctype html><meta charset="utf-8"><title>${APP_NAME}</title>
<style>
:root{color-scheme:light dark}html,body{height:100%;margin:0;background:#fafafa;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
@media (prefers-color-scheme:dark){html,body{background:#09090b;color:#e4e4e7}.sub{color:#a1a1aa!important}.spinner{border-color:#3f3f46!important;border-top-color:#e4e4e7!important}}
body{display:grid;place-items:center}.box{display:flex;flex-direction:column;align-items:center;gap:18px}
.logo{width:72px;height:72px;border-radius:18px;box-shadow:0 8px 30px rgba(0,0,0,.14);image-rendering:pixelated;object-fit:cover}
.logo-fallback{display:grid;place-items:center;background:#faf5ec;color:#3f3143;font-size:28px;font-weight:700}
.title{font-size:15px;font-weight:600;letter-spacing:.01em}.sub{font-size:12px;color:#71717a;display:flex;align-items:center;gap:8px}
.spinner{width:12px;height:12px;border-radius:50%;border:2px solid #e4e4e7;border-top-color:#3f3f46;animation:spin .8s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
</style>
<div class="box">
${splashLogoMarkup()}
<div class="title">${APP_NAME}</div>
<div class="sub"><span class="spinner"></span>正在启动本地服务…</div>
</div>`;
}

function restoreBounds() {
  const saved = readJson(userDataPath('window-state.json'), {});
  const width = Math.max(900, Math.min(Number(saved.width) || 1280, 3000));
  const height = Math.max(600, Math.min(Number(saved.height) || 860, 2000));
  if (Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
    const visible = screen.getAllDisplays().some(display => {
      const area = display.workArea;
      return saved.x < area.x + area.width - 80 && saved.x + width > area.x + 80 && saved.y >= area.y - 20 && saved.y < area.y + area.height - 80;
    });
    if (visible) return { x: saved.x, y: saved.y, width, height };
  }
  return { width, height };
}

function saveBounds(win) {
  try {
    if (win.isDestroyed() || win.isMaximized() || win.isFullScreen()) return;
    const bounds = win.getBounds();
    writeJson(userDataPath('window-state.json'), bounds);
  } catch { /* non-fatal */ }
}

function createWindow() {
  const bounds = restoreBounds();
  const win = new BrowserWindow({
    ...bounds,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: APP_NAME,
    backgroundColor: '#09090b',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      preload: path.join(__dirname, 'preload.cjs')
    }
  });
  state.window = win;

  win.once('ready-to-show', () => win.show());
  // The renderer subscribes on mount, but the periodic check may have already
  // produced a state before that; push the current snapshot once the page is in.
  win.webContents.on('did-finish-load', () => {
    broadcastUpdateState(state.updater?.snapshot() ?? unsupportedUpdateState());
  });
  win.on('focus', () => {
    setDesktopBadgeCount(0);
    if (process.platform === 'win32' && !win.isDestroyed()) {
      try { win.flashFrame(false); } catch { /* ignore */ }
    }
    broadcastWindowFocus(true);
  });
  win.on('blur', () => broadcastWindowFocus(false));
  win.on('minimize', () => broadcastWindowFocus(false));
  win.on('hide', () => broadcastWindowFocus(false));
  win.on('close', () => saveBounds(win));
  win.on('closed', () => { if (state.window === win) state.window = null; });

  const openExternal = url => {
    if (/^(https?:|mailto:)/i.test(url)) void shell.openExternal(url);
  };
  win.webContents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (event, url) => {
    if (state.baseUrl && url.startsWith(state.baseUrl)) return;
    event.preventDefault();
    openExternal(url);
  });
  win.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    log(`页面加载失败：${code} ${description} ${url}`);
    if (state.quitting) return;
    void dialog.showMessageBox(win, {
      type: 'error',
      title: `${APP_NAME} 无法打开界面`,
      message: '本地服务没有响应。',
      detail: `${description}\n${url}\n日志：${state.logPath}`,
      buttons: ['重试', '重启服务', '退出'],
      defaultId: 0,
      cancelId: 2
    }).then(result => {
      if (result.response === 0 && state.baseUrl) void win.loadURL(state.baseUrl);
      else if (result.response === 1) void restartService();
      else app.quit();
    });
  });

  // 仅当网页未调用 event.preventDefault() 时触发（例如 Shift+右键、设置关闭自定义菜单、密码框等逃生场景）。
  win.webContents.on('context-menu', (_event, params) => {
    if (win.isDestroyed()) return;
    const template = [];
    if (params.isEditable) {
      template.push(
        { role: 'cut', label: '剪切', enabled: Boolean(params.editFlags?.canCut) },
        { role: 'copy', label: '复制', enabled: Boolean(params.editFlags?.canCopy) },
        { role: 'paste', label: '粘贴', enabled: Boolean(params.editFlags?.canPaste) },
        { role: 'pasteAndMatchStyle', label: '粘贴为纯文本', enabled: Boolean(params.editFlags?.canPaste) },
        { type: 'separator' },
        { role: 'selectAll', label: '全选', enabled: Boolean(params.editFlags?.canSelectAll) },
        { type: 'separator' }
      );
    } else if (params.selectionText && params.selectionText.trim()) {
      template.push(
        { role: 'copy', label: '复制' },
        { type: 'separator' }
      );
    }
    template.push(
      { role: 'reload', label: '重新加载' },
      { type: 'separator' },
      {
        label: '检查元素',
        click: () => {
          if (!win.isDestroyed()) win.webContents.inspectElement(params.x, params.y);
        }
      }
    );
    Menu.buildFromTemplate(template).popup({ window: win });
  });

  void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(splashHtml())}`);
  return win;
}

function installMenu() {
  const template = [
    ...(process.platform === 'darwin' ? [{ label: APP_NAME, submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'services' }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' }] }] : []),
    {
      label: '文件',
      submenu: [
        {
          label: '重启本地服务',
          click: () => void restartService()
        },
        {
          label: '检查更新…',
          click: () => void checkUpdatesFromMenu()
        },
        {
          label: '在浏览器中打开',
          click: () => { if (state.baseUrl) void shell.openExternal(state.baseUrl); }
        },
        { type: 'separator' },
        {
          label: '打开数据目录',
          click: () => { void shell.openPath(state.dataDir ?? userDataPath('data')); }
        },
        {
          label: '打开日志',
          click: () => { if (state.logPath) void shell.openPath(state.logPath); }
        },
        { type: 'separator' },
        ...(process.platform === 'darwin' ? [] : [{ role: 'quit', label: '退出' }])
      ]
    },
    {
      label: '编辑',
      submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }]
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '刷新界面' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    },
    {
      label: '窗口',
      submenu: [{ role: 'minimize' }, { role: 'zoom' }, ...(process.platform === 'darwin' ? [{ type: 'separator' }, { role: 'front' }] : [{ role: 'close' }])]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function restartService() {
  if (state.restarting) return;
  const win = state.window;
  try {
    await stopDaemon({ forRestart: true });
    const url = await startDaemon();
    if (win && !win.isDestroyed() && url) await win.loadURL(url);
  } catch (error) {
    await dialog.showMessageBox({
      type: 'error',
      title: `${APP_NAME} 重启失败`,
      message: '本地服务重启失败。',
      detail: `${error instanceof Error ? error.message : String(error)}\n\n${logTail(12)}`,
      buttons: ['退出'],
      defaultId: 0
    });
    app.quit();
  }
}

async function boot() {
  state.dataDir = userDataPath('data');
  prepareLog();
  log(`${APP_NAME} ${app.getVersion()} 启动 (${process.platform}/${process.arch})`);
  installMenu();
  registerUpdateIpc();
  registerNetworkIpc();
  registerProjectIpc();
  registerClipboardIpc();
  registerNotificationIpc();
  setUpdater();
  const win = createWindow();
  try {
    const url = await startDaemon();
    if (state.quitting) return;
    await win.loadURL(url);
    // Headless-ish smoke test hook: render the real UI to a PNG and exit.
    // Used by the self-test and available to CI without a display server.
    const capture = process.env.AGENTDOCK_DESKTOP_CAPTURE;
    if (capture) {
      await sleep(numberEnv('AGENTDOCK_DESKTOP_CAPTURE_DELAY_MS', 2_500));
      log(`截图前更新状态：${JSON.stringify(state.updater?.snapshot() ?? unsupportedUpdateState())}`);
      // Smoke-test hook: the update entry lives inside the settings popup, so a
      // plain window capture would only show the "有新版本" dot. Test-only.
      if (process.env.AGENTDOCK_DESKTOP_CAPTURE_OPEN_SETTINGS === '1') {
        await win.webContents.executeJavaScript(`(() => { const buttons = document.querySelectorAll('[aria-haspopup="menu"]'); const last = buttons[buttons.length - 1]; if (last instanceof HTMLElement) { last.click(); return true; } return false; })()`);
        await sleep(500);
      }
      const image = await win.webContents.capturePage();
      fs.mkdirSync(path.dirname(capture), { recursive: true });
      fs.writeFileSync(capture, image.toPNG());
      log(`截图已保存：${capture}`);
      if (process.env.AGENTDOCK_DESKTOP_CAPTURE_QUIT !== '0') app.quit();
    }
  } catch (error) {
    log(`启动失败：${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    await dialog.showMessageBox({
      type: 'error',
      title: `${APP_NAME} 启动失败`,
      message: '本地服务没有启动起来。',
      detail: `${error instanceof Error ? error.message : String(error)}\n\n日志：${state.logPath}`,
      buttons: ['重试', '退出'],
      defaultId: 0,
      cancelId: 1
    }).then(result => {
      if (result.response === 0) void restartService();
      else app.quit();
    });
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const win = state.window;
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });

  app.whenReady().then(boot).catch(error => {
    dialog.showErrorBox(`${APP_NAME} 启动失败`, error instanceof Error ? error.stack ?? error.message : String(error));
    app.quit();
  });

  app.on('activate', () => {
    if (state.window) {
      state.window.show();
      state.window.focus();
      return;
    }
    if (state.baseUrl) createWindow()?.loadURL(state.baseUrl);
  });

  app.on('window-all-closed', () => app.quit());

  app.on('before-quit', event => {
    if (state.quitting) return;
    // The install path stopped the daemon already; let Squirrel/NSIS replace
    // the bundle instead of re-running the normal quit teardown.
    if (state.installingUpdate) {
      state.quitting = true;
      return;
    }
    event.preventDefault();
    state.quitting = true;
    log('退出：停止本地服务');
    void stopDaemon().finally(() => {
      try { state.logStream?.end(); } catch { /* ignore */ }
      app.exit(0);
    });
  });

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => app.quit());
  }
}
