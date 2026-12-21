'use strict';

/**
 * Bridge between the desktop shell and the web UI.
 *
 * The renderer is the same build the daemon serves to browsers, so the updater
 * surface is exposed only when the shell is present. Everything stays inside
 * contextIsolation: no Node APIs, only the small update contract.
 */

const { contextBridge, ipcRenderer } = require('electron');

const STATE_CHANNEL = 'agentdock:desktop-update:state';
const NOTIFY_CLICK_CHANNEL = 'agentdock:desktop-notification:click';
const NOTIFY_FOCUS_CHANNEL = 'agentdock:desktop-notification:focus';
const listeners = new Map();
const notifyClickListeners = new Map();
const notifyFocusListeners = new Map();
let nextListenerId = 1;

ipcRenderer.on(STATE_CHANNEL, (_event, state) => {
  for (const listener of listeners.values()) {
    try {
      listener(state);
    } catch {
      // A renderer listener must never break the bridge for the others.
    }
  }
});

ipcRenderer.on(NOTIFY_CLICK_CHANNEL, (_event, payload) => {
  for (const listener of notifyClickListeners.values()) {
    try {
      listener(payload);
    } catch {
      // Isolate renderer callback failures.
    }
  }
});

ipcRenderer.on(NOTIFY_FOCUS_CHANNEL, (_event, payload) => {
  for (const listener of notifyFocusListeners.values()) {
    try {
      listener(payload);
    } catch {
      // Isolate renderer callback failures.
    }
  }
});

const update = {
  getState: () => ipcRenderer.invoke('agentdock:desktop-update:get'),
  check: () => ipcRenderer.invoke('agentdock:desktop-update:check'),
  download: () => ipcRenderer.invoke('agentdock:desktop-update:download'),
  install: () => ipcRenderer.invoke('agentdock:desktop-update:install'),
  subscribe: listener => {
    const id = nextListenerId++;
    listeners.set(id, listener);
    return id;
  },
  unsubscribe: id => {
    listeners.delete(id);
  }
};

const network = {
  getState: () => ipcRenderer.invoke('agentdock:desktop-network:get'),
  // Toggling restarts the bundled daemon and reloads this window.
  setLanAccess: enabled => ipcRenderer.invoke('agentdock:desktop-network:set-lan-access', enabled)
};

const projects = {
  // 目录选择器只有 macOS 走原生 dialog；其他桌面端由网页退化成手输绝对路径。
  platform: process.platform,
  pickDirectory: () => ipcRenderer.invoke('agentdock:desktop-projects:pick-directory')
};

const notifications = {
  getCapabilities: () => ipcRenderer.invoke('agentdock:desktop-notification:capabilities'),
  isWindowFocused: () => ipcRenderer.invoke('agentdock:desktop-notification:is-focused'),
  show: payload => ipcRenderer.invoke('agentdock:desktop-notification:show', payload),
  setBadge: count => ipcRenderer.invoke('agentdock:desktop-notification:set-badge', count),
  onClick: listener => {
    const id = nextListenerId++;
    notifyClickListeners.set(id, listener);
    return id;
  },
  offClick: id => {
    notifyClickListeners.delete(id);
  },
  onFocusChange: listener => {
    const id = nextListenerId++;
    notifyFocusListeners.set(id, listener);
    return id;
  },
  offFocusChange: id => {
    notifyFocusListeners.delete(id);
  }
};

const clipboard = {
  paste: () => ipcRenderer.invoke('agentdock:desktop-clipboard:paste'),
  pastePlainText: () => ipcRenderer.invoke('agentdock:desktop-clipboard:paste-plain-text'),
  readText: () => ipcRenderer.invoke('agentdock:desktop-clipboard:read-text')
};

contextBridge.exposeInMainWorld('agentdockDesktop', { update, network, projects, notifications, clipboard });
