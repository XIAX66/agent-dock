#!/usr/bin/env node
/**
 * AgentDock SSH Detached Session Host Daemon & Bridge (Zero-Dependency ESM).
 *
 * Deployed on-demand to the remote SSH host (~/.agentdock/ssh-bridge/host-<hash>.mjs)
 * using only Node.js built-in modules. Runs a detached per-session daemon that owns
 * the remote ACP adapter process, persists every turn event to a replayable JSONL
 * journal, serves multiple reconnectable clients over a private Unix domain socket,
 * and keeps running turns alive when the local AgentDock process disconnects, shuts
 * down, or restarts.
 *
 * Subcommands:
 *   daemon    --dir <sessionDir>
 *   bridge    --dir <sessionDir> [--attach-only] [--after-seq <n>]
 *   terminate --dir <sessionDir> [--discard-session]
 *   cancel    --dir <sessionDir> [--reason <text>]
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import readline from 'node:readline';

const PROTOCOL_VERSION = 1;
const DEFAULT_IDLE_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const SOCKET_CONNECT_TIMEOUT_MS = 10_000;
const ACP_INIT_TIMEOUT_MS = 60_000;
const ACP_CLOSE_GRACE_MS = 2_500;
const REPLAY_DRAIN_IDLE_MS = 120;
const REPLAY_DRAIN_MAX_MS = 1_500;

function nowIso() {
  return new Date().toISOString();
}

function parseCliArgs(argv) {
  const mode = argv[2] ?? '';
  const opts = {};
  for (let i = 3; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--dir' && i + 1 < argv.length) {
      opts.dir = argv[++i];
    } else if (token === '--attach-only') {
      opts.attachOnly = true;
    } else if (token === '--discard-session') {
      opts.discardSession = true;
    } else if (token === '--after-seq' && i + 1 < argv.length) {
      const parsed = Number(argv[++i]);
      opts.afterSeq = Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 0;
    } else if (token === '--reason' && i + 1 < argv.length) {
      opts.reason = argv[++i];
    }
  }
  return { mode, opts };
}

function ensurePrivateDir(dirPath) {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try { chmodSync(dirPath, 0o700); } catch { /* best-effort */ }
}

/**
 * Derive a short, collision-free Unix domain socket path that always stays well
 * below POSIX sun_path limits (104 bytes on macOS, 108 bytes on Linux), even when
 * $HOME or sessionId is long. Verifies directory ownership on shared /tmp hosts.
 */
function resolveSocketPath(sessionDir) {
  const absDir = resolve(sessionDir);
  const directCandidate = join(absDir, 'h.sock');
  if (Buffer.byteLength(directCandidate) <= 92) {
    return directCandidate;
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'u';
  const hash = createHash('sha256').update(absDir).digest('hex').slice(0, 16);
  const shortDir = join('/tmp', `ad-ssh-${uid}`);
  try {
    if (existsSync(shortDir)) {
      const st = lstatSync(shortDir);
      if (st.isDirectory() && !st.isSymbolicLink() && (typeof process.getuid !== 'function' || st.uid === process.getuid())) {
        try { chmodSync(shortDir, 0o700); } catch { /* best-effort */ }
        return join(shortDir, `${hash}.sock`);
      }
    } else {
      mkdirSync(shortDir, { recursive: true, mode: 0o700 });
      try { chmodSync(shortDir, 0o700); } catch { /* best-effort */ }
      return join(shortDir, `${hash}.sock`);
    }
  } catch { /* fall back to sessionDir */ }
  return directCandidate;
}

function safeUnlink(filePath) {
  try { unlinkSync(filePath); } catch { /* ignore */ }
}

function atomicWriteJson(filePath, value) {
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  renameSync(tmp, filePath);
}

function readJsonFile(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function readJournalAfter(journalPath, afterSeq = 0) {
  if (!existsSync(journalPath)) return [];
  const entries = [];
  let raw = '';
  try {
    raw = readFileSync(journalPath, 'utf8');
  } catch {
    return [];
  }
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed.seq === 'number' && parsed.seq > afterSeq) {
        entries.push(parsed);
      }
    } catch {
      // Ignore torn tail lines if an abrupt host power loss occurred mid-write.
    }
  }
  return entries;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function flattenRiskText(value, output = []) {
  if (typeof value === 'string') output.push(value);
  else if (Array.isArray(value)) for (const item of value) flattenRiskText(item, output);
  else if (value && typeof value === 'object') for (const item of Object.values(value)) flattenRiskText(item, output);
  return output;
}

function pickPermissionOption(options, kinds) {
  if (!Array.isArray(options)) return undefined;
  for (const kind of kinds) {
    const match = options.find(opt => opt && opt.kind === kind && typeof opt.optionId === 'string');
    if (match) return match;
  }
  return undefined;
}

function permissionResponseFor(options, decision) {
  const list = Array.isArray(options) ? options : [];
  if (decision === 'cancel' || list.length === 0) {
    return { outcome: { outcome: 'cancelled' } };
  }
  if (decision === 'allow') {
    const chosen = pickPermissionOption(list, ['allow_once', 'allow_always']) ?? list[0];
    return chosen?.optionId
      ? { outcome: { outcome: 'selected', optionId: chosen.optionId } }
      : { outcome: { outcome: 'cancelled' } };
  }
  const preferredCodex = list.find(opt => opt?.kind === 'reject_once' && (opt.optionId === 'decline' || opt.optionId === 'reject_permissions'));
  const chosen = preferredCodex ?? pickPermissionOption(list, ['reject_once', 'reject_always']);
  return chosen?.optionId
    ? { outcome: { outcome: 'selected', optionId: chosen.optionId } }
    : { outcome: { outcome: 'cancelled' } };
}

function inferToolKind(params) {
  const rawKind = params?.toolCall?.kind;
  if (typeof rawKind === 'string' && rawKind.trim()) return rawKind.trim().toLowerCase();
  const title = String(params?.toolCall?.title ?? '').toLowerCase();
  if (/\b(read|search|grep|glob|find|list|fetch|web_fetch|web_search)\b/.test(title)) return 'read';
  return '';
}

function extractErrorMessage(err) {
  if (!err) return 'Unknown error';
  if (typeof err === 'string') return err;
  if (typeof err === 'object') {
    const data = err.data;
    if (data && typeof data === 'object') {
      if (typeof data.details === 'string' && data.details.trim()) return data.details.trim();
      if (typeof data.message === 'string' && data.message.trim()) return data.message.trim();
    }
    if (typeof err.message === 'string' && err.message.trim()) return err.message.trim();
  }
  return String(err);
}

function isMissingOrIncompatibleSessionError(err) {
  const msg = extractErrorMessage(err);
  return /could not be resumed|resource not found|(?:thread|session)\s+[^\n]*not found|no rollout found|session has ended|query closed|model_provider[^\n]*mismatch|provider[^\n]*mismatch/i.test(msg);
}

function normalizeConfigOptions(response) {
  if (!response || typeof response !== 'object') return undefined;
  const raw = response.configOptions ?? response.config_options;
  return Array.isArray(raw) ? raw : undefined;
}

function findConfigOption(options, predicate) {
  return Array.isArray(options) ? options.find(opt => opt && typeof opt === 'object' && predicate(opt)) : undefined;
}

function buildSessionMeta(config) {
  const meta = {};
  const isClaude = config.agentId === 'claude' || /claude-agent-acp/i.test(String(config.adapterPackage ?? ''));
  const claudeCodeOptions = {};
  if (isClaude) {
    claudeCodeOptions.settingSources = ['project', 'local'];
    if (typeof config.model === 'string' && config.model.trim()) {
      claudeCodeOptions.model = config.model.trim();
    }
    meta.claudeCode = { options: claudeCodeOptions };
  }
  if (typeof config.systemPrompt === 'string' && config.systemPrompt.length > 0) {
    meta.systemPrompt = config.systemPrompt;
  }
  return Object.keys(meta).length > 0 ? meta : undefined;
}

function extractUsageFromRecord(rawUsage) {
  if (!rawUsage || typeof rawUsage !== 'object') return null;
  const num = v => {
    const n = Number(v ?? 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const inputTokens = num(rawUsage.input_tokens ?? rawUsage.inputTokens);
  const rawOutput = num(rawUsage.output_tokens ?? rawUsage.outputTokens);
  const cacheReadTokens = num(rawUsage.cache_read_input_tokens ?? rawUsage.cachedReadTokens ?? rawUsage.cacheReadTokens);
  const cacheWriteTokens = num(rawUsage.cache_creation_input_tokens ?? rawUsage.cachedWriteTokens ?? rawUsage.cacheWriteTokens);
  const thoughtTokens = num(rawUsage.thought_tokens ?? rawUsage.thoughtTokens);
  const rawTotal = num(rawUsage.total_tokens ?? rawUsage.totalTokens);
  const baseSum = inputTokens + rawOutput + cacheReadTokens + cacheWriteTokens;
  const outputTokens = thoughtTokens > 0 && rawTotal > 0 && rawTotal === baseSum + thoughtTokens
    ? rawOutput + thoughtTokens
    : rawOutput;
  const totalTokens = rawTotal > 0 ? rawTotal : inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  if (totalTokens <= 0 && inputTokens <= 0 && outputTokens <= 0) return null;
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, thoughtTokens, totalTokens };
}

function tryConnectSocket(socketPath, timeoutMs = 1_500) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error('Socket connect timed out'));
    }, timeoutMs);
    socket.once('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

// ============================================================================
// Daemon mode: owns ACP adapter child, Unix socket server & replayable journal
// ============================================================================

async function runDaemon(sessionDir) {
  ensurePrivateDir(sessionDir);
  const socketPath = resolveSocketPath(sessionDir);
  const pidPath = join(sessionDir, 'host.pid');
  const statePath = join(sessionDir, 'state.json');
  const journalPath = join(sessionDir, 'events.jsonl');

  // Guard against duplicate daemons for the same session directory.
  if (existsSync(socketPath)) {
    try {
      const probe = await tryConnectSocket(socketPath, 500);
      probe.destroy();
      process.exit(0);
    } catch {
      const oldPidInfo = readJsonFile(pidPath);
      if (oldPidInfo && isPidAlive(oldPidInfo.pid) && oldPidInfo.pid !== process.pid) {
        await sleep(200);
        try {
          const retry = await tryConnectSocket(socketPath, 500);
          retry.destroy();
          process.exit(0);
        } catch {
          // Stale or dead socket
        }
      }
      safeUnlink(socketPath);
    }
  }

  // Never exit on SIGHUP (SSH disconnect or terminal hangup).
  process.on('SIGHUP', () => {});

  const priorState = readJsonFile(statePath);
  const existingEvents = readJournalAfter(journalPath, 0);
  const maxJournalSeq = existingEvents.reduce((max, item) => Math.max(max, item.seq || 0), 0);
  let nextSeq = Math.max(priorState?.lastSeq ?? 0, maxJournalSeq);

  const state = {
    version: 1,
    hostId: priorState?.hostId ?? '',
    status: 'initializing',
    pid: process.pid,
    acpPid: null,
    acpSessionId: priorState?.acpSessionId ?? null,
    steeringSupported: false,
    configOptions: priorState?.configOptions ?? [],
    models: priorState?.models ?? null,
    currentModel: priorState?.currentModel ?? null,
    currentReasoningEffort: priorState?.currentReasoningEffort ?? null,
    fastMode: typeof priorState?.fastMode === 'boolean' ? priorState.fastMode : null,
    title: priorState?.title ?? null,
    activeTurnId: null,
    lastSeq: nextSeq,
    turns: priorState?.turns && typeof priorState.turns === 'object' ? { ...priorState.turns } : {},
    pendingPermissions: [],
    sessionRebuilt: false,
    updatedAt: nowIso()
  };

  function persistState() {
    state.lastSeq = nextSeq;
    state.updatedAt = nowIso();
    try { atomicWriteJson(statePath, state); } catch { /* best-effort */ }
  }

  try {
    atomicWriteJson(pidPath, { pid: process.pid, socketPath, startedAt: nowIso() });
  } catch { /* best-effort */ }
  persistState();

  const clients = new Set();
  const attachedClients = new Set();
  let config = null;
  let acpChild = null;
  let acpRl = null;
  let nextRpcId = 1;
  const pendingRpc = new Map();
  let initializeResult = null;
  let initPromise = null;
  let initialized = false;
  let suppressReplayUpdates = false;
  let lastUpdateAt = 0;
  let activeTurn = null; // { turnId, startedAt, firstOutputAt, cancelRequested, usage, costUsd }
  const pendingPermissions = new Map(); // id -> { id, rpcId, options, toolCallId, title, turnId }
  let permissionMode = 'full-trust';
  let riskPolicy = null;
  let stderrTail = [];
  let idleTimer = null;
  let idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS;
  let terminating = false;

  function writeToClient(socket, payload) {
    if (!socket || socket.destroyed) return;
    try {
      socket.write(`${JSON.stringify(payload)}\n`);
    } catch { /* ignore broken pipe */ }
  }

  function broadcastEvent(entry) {
    for (const client of attachedClients) {
      writeToClient(client, { type: 'event', entry });
    }
  }

  function appendEvent(kind, data, turnId = activeTurn?.turnId ?? null) {
    nextSeq += 1;
    const entry = {
      seq: nextSeq,
      turnId,
      ts: nowIso(),
      kind,
      data
    };
    try {
      appendFileSync(journalPath, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    } catch { /* best-effort */ }
    state.lastSeq = nextSeq;
    broadcastEvent(entry);
    return entry;
  }

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleTimerIfNeeded() {
    clearIdleTimer();
    if (terminating || activeTurn || attachedClients.size > 0) return;
    if (!(idleTimeoutMs > 0)) return;
    idleTimer = setTimeout(() => {
      if (activeTurn || attachedClients.size > 0 || terminating) return;
      void shutdownDaemon({ reason: 'idle_timeout', discardSession: false, markTerminated: false });
    }, idleTimeoutMs);
    idleTimer.unref?.();
  }

  function sendAcpRaw(message) {
    if (!acpChild || !acpChild.stdin || acpChild.stdin.destroyed) {
      throw new Error('ACP child stdin is closed');
    }
    acpChild.stdin.write(`${JSON.stringify(message)}\n`);
  }

  function sendAcpRequest(method, params, timeoutMs = 0) {
    const id = nextRpcId++;
    return new Promise((resolve, reject) => {
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          pendingRpc.delete(id);
          reject(new Error(`ACP request "${method}" timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }
      pendingRpc.set(id, {
        method,
        resolve: val => { if (timer) clearTimeout(timer); resolve(val); },
        reject: err => { if (timer) clearTimeout(timer); reject(err); }
      });
      try {
        sendAcpRaw({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        pendingRpc.delete(id);
        reject(err);
      }
    });
  }

  function sendAcpNotification(method, params) {
    sendAcpRaw({ jsonrpc: '2.0', method, params });
  }

  function sendAcpResponse(id, result) {
    sendAcpRaw({ jsonrpc: '2.0', id, result });
  }

  function syncPendingPermissionsState() {
    state.pendingPermissions = [...pendingPermissions.values()].map(item => ({
      id: item.id,
      toolCallId: item.toolCallId,
      title: item.title,
      options: item.options,
      turnId: item.turnId
    }));
    persistState();
  }

  function cancelAllPendingPermissions() {
    for (const [id, pending] of [...pendingPermissions.entries()]) {
      pendingPermissions.delete(id);
      try {
        sendAcpResponse(pending.rpcId, permissionResponseFor(pending.options, 'cancel'));
      } catch { /* ignore */ }
    }
    syncPendingPermissionsState();
  }

  function handleAcpPermissionRequest(rpcId, params) {
    const toolCall = params?.toolCall ?? {};
    const options = Array.isArray(params?.options) ? params.options : [];
    const id = toolCall.toolCallId || `perm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const title = toolCall.title || 'Permission required';

    if (riskPolicy?.enabled && !riskPolicy.authorized && typeof riskPolicy.pattern === 'string' && riskPolicy.pattern) {
      try {
        const re = new RegExp(riskPolicy.pattern, 'i');
        const candidate = flattenRiskText({ title: toolCall.title, input: toolCall.rawInput ?? toolCall.input ?? params }).join('\n');
        if (re.test(candidate)) {
          appendEvent('permission_request', {
            id,
            toolCallId: toolCall.toolCallId,
            title: `高危操作已被 AgentDock 拦截：${title}`,
            options: [],
            status: 'rejected'
          });
          sendAcpResponse(rpcId, permissionResponseFor(options, 'reject'));
          return;
        }
      } catch (err) {
        appendEvent('permission_request', {
          id,
          toolCallId: toolCall.toolCallId,
          title: `安全正则匹配异常，已拒绝操作：${extractErrorMessage(err)}`,
          options: [],
          status: 'rejected'
        });
        sendAcpResponse(rpcId, permissionResponseFor(options, 'reject'));
        return;
      }
    }

    if (permissionMode === 'full-trust') {
      sendAcpResponse(rpcId, permissionResponseFor(options, 'allow'));
      return;
    }
    if (permissionMode === 'deny-all') {
      sendAcpResponse(rpcId, permissionResponseFor(options, 'reject'));
      return;
    }
    if (permissionMode === 'approve-reads' && /read|search|fetch/i.test(inferToolKind(params))) {
      sendAcpResponse(rpcId, permissionResponseFor(options, 'allow'));
      return;
    }

    const entry = {
      id,
      rpcId,
      toolCallId: toolCall.toolCallId,
      title,
      options: options.map(opt => ({
        id: opt.optionId ?? opt.id,
        optionId: opt.optionId ?? opt.id,
        label: opt.name ?? opt.label ?? opt.optionId,
        kind: opt.kind
      })),
      rawOptions: options,
      turnId: activeTurn?.turnId ?? null
    };
    pendingPermissions.set(id, entry);
    syncPendingPermissionsState();
    appendEvent('permission_request', {
      id,
      toolCallId: toolCall.toolCallId,
      title,
      options: entry.options,
      status: 'pending'
    });
  }

  function handleAcpSessionUpdate(message) {
    lastUpdateAt = Date.now();
    const update = message?.params?.update ?? message?.update ?? {};
    const kind = update.sessionUpdate;

    // Metadata updates should always be captured even during load replay.
    if (kind === 'config_option_update') {
      const nextOpts = normalizeConfigOptions(update) ?? normalizeConfigOptions(message?.params);
      if (nextOpts) {
        state.configOptions = nextOpts;
        persistState();
      }
      return;
    }
    if (kind === 'session_info_update') {
      const nextTitle = typeof update.title === 'string' && update.title.trim() ? update.title.trim() : null;
      if (nextTitle && nextTitle !== state.title) {
        state.title = nextTitle;
        persistState();
        if (!suppressReplayUpdates) {
          appendEvent('session_title', { title: nextTitle });
        }
      }
      return;
    }
    if (kind === 'current_mode_update') {
      return;
    }
    if (suppressReplayUpdates) {
      return;
    }

    if (kind === 'usage_update') {
      const breakdown = extractUsageFromRecord(update._meta?.usage ?? update.breakdown);
      if (breakdown && activeTurn) {
        activeTurn.usage = breakdown;
      }
      if (typeof update.cost?.amount === 'number' && Number.isFinite(update.cost.amount) && activeTurn) {
        activeTurn.costUsd = update.cost.amount;
      }
    }

    if (activeTurn && activeTurn.firstOutputAt === null) {
      if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk' || kind === 'tool_call') {
        activeTurn.firstOutputAt = Date.now();
      }
    }

    appendEvent('acp_update', message);
  }

  function handleAcpLine(line) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('{')) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    // Response to our outgoing JSON-RPC request
    if (msg.id !== undefined && msg.method === undefined && (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error'))) {
      const pending = pendingRpc.get(msg.id);
      if (!pending) return;
      pendingRpc.delete(msg.id);
      if (msg.error) {
        const err = new Error(extractErrorMessage(msg.error));
        err.code = msg.error.code;
        err.data = msg.error.data;
        pending.reject(err);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Incoming request from ACP agent to client
    if (msg.id !== undefined && typeof msg.method === 'string') {
      if (msg.method === 'session/request_permission') {
        handleAcpPermissionRequest(msg.id, msg.params);
        return;
      }
      // Unsupported client callback -> return JSON-RPC method not found cleanly
      try {
        sendAcpRaw({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Unsupported client method: ${msg.method}` }
        });
      } catch { /* ignore */ }
      return;
    }

    // Notification from ACP agent
    if (typeof msg.method === 'string') {
      if (msg.method === 'session/update') {
        handleAcpSessionUpdate(msg);
      }
    }
  }

  async function waitForReplayDrain() {
    const start = Date.now();
    while (Date.now() - start < REPLAY_DRAIN_MAX_MS) {
      if (Date.now() - lastUpdateAt >= REPLAY_DRAIN_IDLE_MS) return;
      await sleep(30);
    }
  }

  async function applyMode(modeId) {
    if (!state.acpSessionId) return;
    await sendAcpRequest('session/set_mode', { sessionId: state.acpSessionId, modeId }, 20_000);
  }

  async function applyPermissionModeOnAcp() {
    if (!state.acpSessionId || !config) return;
    const isCodex = config.agentId === 'codex' || /codex-acp/i.test(String(config.adapterPackage ?? ''));
    const isClaude = config.agentId === 'claude' || /claude-agent-acp/i.test(String(config.adapterPackage ?? ''));
    if (isCodex) {
      const mode = permissionMode === 'full-trust' ? 'agent-full-access' : 'read-only';
      try { await applyMode(mode); } catch { /* adapter may not advertise set_mode */ }
    } else if (isClaude) {
      const bypassAllowed = permissionMode === 'full-trust' && !(riskPolicy?.enabled && !riskPolicy.authorized);
      const mode = bypassAllowed ? 'bypassPermissions' : 'default';
      try {
        await applyMode(mode);
      } catch {
        if (mode === 'bypassPermissions') {
          try { await applyMode('default'); } catch { /* ignore */ }
        }
      }
    }
  }

  async function applyConfigOption(key, value) {
    if (!state.acpSessionId) throw new Error('ACP session not initialized');
    const res = await sendAcpRequest('session/set_config_option', {
      sessionId: state.acpSessionId,
      configId: key,
      value
    }, 20_000);
    const nextOpts = normalizeConfigOptions(res);
    if (nextOpts) state.configOptions = nextOpts;
    persistState();
    return { configOptions: state.configOptions };
  }

  async function applyInitialPreferences(cfg) {
    await applyPermissionModeOnAcp();
    if (cfg.model) {
      const modelOpt = findConfigOption(state.configOptions, opt => opt.id === 'model' || opt.category === 'model');
      if (modelOpt && typeof modelOpt.id === 'string' && modelOpt.currentValue !== cfg.model) {
        try {
          await applyConfigOption(modelOpt.id, cfg.model);
          state.currentModel = cfg.model;
        } catch {
          // Non-fatal on startup; keep adapter default if unadvertised.
        }
      } else {
        state.currentModel = cfg.model;
      }
    }
    if (cfg.reasoningEffort) {
      const effortOpt = findConfigOption(state.configOptions, opt => opt.category === 'thought_level' || opt.id === 'reasoning_effort' || opt.id === 'effort');
      if (effortOpt && typeof effortOpt.id === 'string' && effortOpt.currentValue !== cfg.reasoningEffort) {
        try {
          await applyConfigOption(effortOpt.id, cfg.reasoningEffort);
          state.currentReasoningEffort = cfg.reasoningEffort;
        } catch { /* ignore */ }
      } else {
        state.currentReasoningEffort = cfg.reasoningEffort;
      }
    }
    if (typeof cfg.fastMode === 'boolean') {
      const fastOpt = findConfigOption(state.configOptions, opt => opt.id === 'fast-mode' || opt.id === 'fast_mode');
      if (fastOpt && typeof fastOpt.id === 'string') {
        try {
          await applyConfigOption(fastOpt.id, cfg.fastMode ? 'on' : 'off');
          state.fastMode = cfg.fastMode;
        } catch { /* ignore */ }
      }
    }
    persistState();
  }

  async function startAcpChild(cfg) {
    config = cfg;
    if (typeof cfg.idleTimeoutMs === 'number' && cfg.idleTimeoutMs >= 0) {
      idleTimeoutMs = cfg.idleTimeoutMs;
    }
    if (cfg.hostId) state.hostId = cfg.hostId;
    if (cfg.permissionMode) permissionMode = cfg.permissionMode;
    if (cfg.riskPolicy !== undefined) riskPolicy = cfg.riskPolicy;

    const command = cfg.command || 'npx';
    const args = Array.isArray(cfg.args) ? cfg.args : ['-y', cfg.adapterPackage];
    const childEnv = { ...process.env, ...(cfg.env ?? {}) };
    stderrTail = [];

    const child = spawn(command, args, {
      cwd: cfg.cwd || process.cwd(),
      env: childEnv,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    acpChild = child;
    state.acpPid = child.pid ?? null;
    persistState();

    const spawnFailed = new Promise((_, reject) => {
      child.once('error', err => reject(err));
    });
    spawnFailed.catch(() => {});

    child.stderr.on('data', chunk => {
      for (const l of String(chunk).split('\n')) {
        const t = l.trim();
        if (!t) continue;
        stderrTail.push(t);
        if (stderrTail.length > 40) stderrTail.shift();
      }
    });

    acpRl = readline.createInterface({ input: child.stdout });
    acpRl.on('line', handleAcpLine);

    child.once('exit', (code, signal) => {
      if (acpChild !== child) return;
      acpChild = null;
      state.acpPid = null;
      const reason = stderrTail.length
        ? `Remote ACP process exited (code=${code ?? 'null'}, signal=${signal ?? 'none'}): ${stderrTail.slice(-4).join(' | ')}`
        : `Remote ACP process exited (code=${code ?? 'null'}, signal=${signal ?? 'none'})`;
      for (const [id, pending] of [...pendingRpc.entries()]) {
        pendingRpc.delete(id);
        pending.reject(new Error(reason));
      }
      if (activeTurn) {
        const turn = activeTurn;
        activeTurn = null;
        state.activeTurnId = null;
        cancelAllPendingPermissions();
        const status = turn.cancelRequested ? 'cancelled' : 'failed';
        state.turns[turn.turnId] = {
          ...(state.turns[turn.turnId] ?? { turnId: turn.turnId, startedAt: turn.startedAt }),
          status,
          ...(status === 'cancelled' ? { stopReason: 'cancelled' } : { error: reason }),
          finishedAt: nowIso()
        };
        appendEvent('turn_finished', {
          turnId: turn.turnId,
          status,
          ...(status === 'cancelled' ? { stopReason: 'cancelled' } : { error: reason })
        }, turn.turnId);
      }
      if (!terminating) {
        state.status = 'dead';
        persistState();
      }
      scheduleIdleTimerIfNeeded();
    });

    const initRes = await Promise.race([
      sendAcpRequest('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'agent-dock-ssh-host', version: '1.0.0' }
      }, ACP_INIT_TIMEOUT_MS),
      spawnFailed
    ]);
    initializeResult = initRes;
    const steering = initRes?._meta?.steering;
    state.steeringSupported = Boolean(steering && typeof steering === 'object' && steering.supported === true);

    const targetResumeId = cfg.discardSession ? null : (cfg.resumeSessionId || state.acpSessionId || null);
    const meta = buildSessionMeta(cfg);
    let sessionResponse = null;

    if (targetResumeId) {
      const caps = initRes?.agentCapabilities ?? {};
      const canResume = Boolean(caps?.sessionCapabilities?.resume);
      const canLoad = Boolean(caps?.loadSession);
      try {
        if (canResume) {
          sessionResponse = await sendAcpRequest('session/resume', {
            sessionId: targetResumeId,
            cwd: cfg.cwd,
            mcpServers: [],
            ...(meta ? { _meta: meta } : {})
          }, ACP_INIT_TIMEOUT_MS);
          state.acpSessionId = sessionResponse?.sessionId || targetResumeId;
        } else if (canLoad) {
          suppressReplayUpdates = true;
          lastUpdateAt = Date.now();
          try {
            sessionResponse = await sendAcpRequest('session/load', {
              sessionId: targetResumeId,
              cwd: cfg.cwd,
              mcpServers: [],
              ...(meta ? { _meta: meta } : {})
            }, ACP_INIT_TIMEOUT_MS);
            await waitForReplayDrain();
          } finally {
            suppressReplayUpdates = false;
          }
          state.acpSessionId = sessionResponse?.sessionId || targetResumeId;
        }
      } catch (err) {
        if (!isMissingOrIncompatibleSessionError(err) && cfg.allowFallbackNew === false) {
          throw err;
        }
        state.sessionRebuilt = true;
        sessionResponse = null;
      }
    }

    if (!sessionResponse) {
      sessionResponse = await sendAcpRequest('session/new', {
        cwd: cfg.cwd,
        mcpServers: [],
        ...(meta ? { _meta: meta } : {})
      }, ACP_INIT_TIMEOUT_MS);
      state.acpSessionId = sessionResponse?.sessionId || null;
    }

    const opts = normalizeConfigOptions(sessionResponse);
    if (opts) state.configOptions = opts;
    if (sessionResponse?.models) state.models = sessionResponse.models;
    await applyInitialPreferences(cfg);

    initialized = true;
    state.status = 'ready';
    persistState();
  }

  async function ensureInitialized(cfg) {
    if (initialized && acpChild && acpChild.exitCode === null) {
      if (cfg?.permissionMode) {
        permissionMode = cfg.permissionMode;
        await applyPermissionModeOnAcp().catch(() => {});
      }
      if (cfg?.riskPolicy !== undefined) riskPolicy = cfg.riskPolicy;
      return;
    }
    if (initPromise) return initPromise;
    initPromise = startAcpChild(cfg).finally(() => {
      initPromise = null;
    });
    return initPromise;
  }

  async function startTurn(cmd) {
    const turnId = String(cmd.turnId || `turn-${Date.now()}`);
    const existing = state.turns[turnId];
    if (existing) {
      return { turnId, status: existing.status, alreadyExists: true };
    }
    if (activeTurn) {
      throw new Error(`Another turn (${activeTurn.turnId}) is already in progress`);
    }
    if (!initialized || !acpChild || acpChild.exitCode !== null) {
      if (!config) throw new Error('Session host is not initialized');
      await ensureInitialized(config);
    }
    if (cmd.permissionMode) {
      permissionMode = cmd.permissionMode;
      await applyPermissionModeOnAcp().catch(() => {});
    }
    if (cmd.riskPolicy !== undefined) riskPolicy = cmd.riskPolicy;

    clearIdleTimer();
    const startedAt = nowIso();
    const startedAtMs = Date.now();
    activeTurn = {
      turnId,
      startedAt,
      startedAtMs,
      firstOutputAt: null,
      cancelRequested: false,
      usage: null,
      costUsd: null
    };
    state.activeTurnId = turnId;
    state.status = 'running';
    const startEntry = appendEvent('turn_started', { turnId }, turnId);
    state.turns[turnId] = {
      turnId,
      status: 'running',
      startedAt,
      startSeq: startEntry.seq
    };
    persistState();

    // Run ACP session/prompt asynchronously so client socket stays responsive to cancel/steer/attach/detach.
    void (async () => {
      const turn = activeTurn;
      try {
        const result = await sendAcpRequest('session/prompt', {
          sessionId: state.acpSessionId,
          prompt: [{ type: 'text', text: String(cmd.prompt ?? '') }]
        });
        if (!turn) return;
        const finishedAtMs = Date.now();
        const stopReason = typeof result?.stopReason === 'string' ? result.stopReason : (turn.cancelRequested ? 'cancelled' : 'end_turn');
        const status = (stopReason === 'cancelled' || turn.cancelRequested) ? 'cancelled' : 'completed';

        const finalUsage = extractUsageFromRecord(result?._meta?.usage) ?? turn.usage;
        if (finalUsage) {
          const durationMs = Math.max(1, finishedAtMs - turn.startedAtMs);
          appendEvent('turn_usage', {
            requestId: turnId,
            ...finalUsage,
            ...(turn.costUsd !== null ? { costUsd: turn.costUsd } : {}),
            durationMs,
            ...(turn.firstOutputAt !== null ? { ttftMs: Math.max(0, turn.firstOutputAt - turn.startedAtMs) } : {})
          }, turnId);
        }

        if (activeTurn === turn) {
          activeTurn = null;
          state.activeTurnId = null;
          state.status = 'ready';
        }
        cancelAllPendingPermissions();
        const finishEntry = appendEvent('turn_finished', {
          turnId,
          status,
          stopReason,
          ...(state.title ? { title: state.title } : {})
        }, turnId);
        state.turns[turnId] = {
          ...(state.turns[turnId] ?? { turnId, startedAt }),
          status,
          stopReason,
          finishedAt: nowIso(),
          endSeq: finishEntry.seq
        };
        persistState();
      } catch (err) {
        if (!turn) return;
        if (activeTurn !== turn) return;
        activeTurn = null;
        state.activeTurnId = null;
        state.status = acpChild ? 'ready' : 'dead';
        cancelAllPendingPermissions();
        const status = turn.cancelRequested ? 'cancelled' : 'failed';
        const errorMessage = extractErrorMessage(err);
        const finishEntry = appendEvent('turn_finished', {
          turnId,
          status,
          ...(status === 'cancelled' ? { stopReason: 'cancelled' } : { error: errorMessage })
        }, turnId);
        state.turns[turnId] = {
          ...(state.turns[turnId] ?? { turnId, startedAt }),
          status,
          ...(status === 'cancelled' ? { stopReason: 'cancelled' } : { error: errorMessage }),
          finishedAt: nowIso(),
          endSeq: finishEntry.seq
        };
        persistState();
      } finally {
        scheduleIdleTimerIfNeeded();
      }
    })();

    return { turnId, status: 'running', startSeq: startEntry.seq };
  }

  async function cancelActiveTurn() {
    if (!activeTurn) return { cancelled: false };
    activeTurn.cancelRequested = true;
    cancelAllPendingPermissions();
    if (acpChild && state.acpSessionId) {
      try {
        sendAcpNotification('session/cancel', { sessionId: state.acpSessionId });
      } catch { /* ignore */ }
    }
    return { cancelled: true, turnId: activeTurn.turnId };
  }

  function signalChildTree(child, sig) {
    if (child.pid && process.platform !== 'win32') {
      try {
        process.kill(-child.pid, sig);
        return;
      } catch { /* fall through to direct child kill */ }
    }
    try { child.kill(sig); } catch { /* ignore */ }
  }

  async function terminateAcpChild() {
    const child = acpChild;
    if (!child) return;
    if (activeTurn) {
      await cancelActiveTurn().catch(() => {});
    }
    if (state.acpSessionId && initializeResult?.agentCapabilities?.sessionCapabilities?.close) {
      await sendAcpRequest('session/close', { sessionId: state.acpSessionId }, 2_000).catch(() => {});
    }
    try { child.stdin?.end(); } catch { /* ignore */ }
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise(resolve => {
        let done = false;
        const finish = () => { if (!done) { done = true; clearTimeout(timer); resolve(); } };
        const timer = setTimeout(() => {
          signalChildTree(child, 'SIGKILL');
          finish();
        }, ACP_CLOSE_GRACE_MS);
        child.once('exit', finish);
        signalChildTree(child, 'SIGTERM');
      });
    }
    acpChild = null;
    state.acpPid = null;
  }

  async function shutdownDaemon({ reason = 'terminate', discardSession = false, markTerminated = true, notifySocket = null, reqId = null } = {}) {
    if (terminating) return;
    terminating = true;
    clearIdleTimer();
    cancelAllPendingPermissions();
    await terminateAcpChild().catch(() => {});
    if (discardSession) {
      state.acpSessionId = null;
    }
    if (markTerminated) {
      state.status = 'terminated';
      state.terminatedReason = reason;
    } else if (state.status !== 'dead') {
      state.status = 'idle_exited';
    }
    persistState();

    if (notifySocket) {
      writeToClient(notifySocket, { type: 'terminated', ...(reqId ? { reqId } : {}) });
    }
    for (const sock of [...clients]) {
      if (sock !== notifySocket) {
        writeToClient(sock, { type: 'terminated' });
      }
      try { sock.end(); } catch { /* ignore */ }
    }
    try { server.close(); } catch { /* ignore */ }
    safeUnlink(socketPath);
    safeUnlink(pidPath);
    setTimeout(() => process.exit(0), 50).unref?.();
  }

  async function handleClientCommand(socket, msg) {
    const reqId = msg.reqId;
    const replyOk = (data = {}) => {
      if (reqId !== undefined) writeToClient(socket, { type: 'ack', reqId, ok: true, data });
    };
    const replyErr = (error, code) => {
      if (reqId !== undefined) writeToClient(socket, { type: 'ack', reqId, ok: false, error: extractErrorMessage(error), ...(code ? { code } : {}) });
    };

    try {
      switch (msg.type) {
        case 'ping': {
          writeToClient(socket, { type: 'pong', ...(reqId !== undefined ? { reqId } : {}), ts: nowIso() });
          return;
        }
        case 'init': {
          await ensureInitialized(msg.config ?? {});
          replyOk({ state });
          return;
        }
        case 'attach': {
          clearIdleTimer();
          const afterSeq = Number.isFinite(msg.afterSeq) && msg.afterSeq >= 0 ? Math.floor(msg.afterSeq) : 0;
          const missed = readJournalAfter(journalPath, afterSeq);
          for (const entry of missed) {
            writeToClient(socket, { type: 'event', entry });
          }
          attachedClients.add(socket);
          writeToClient(socket, { type: 'attached', ...(reqId !== undefined ? { reqId } : {}), state });
          return;
        }
        case 'detach': {
          attachedClients.delete(socket);
          replyOk({ detached: true });
          try { socket.end(); } catch { /* ignore */ }
          scheduleIdleTimerIfNeeded();
          return;
        }
        case 'status': {
          replyOk({ state });
          return;
        }
        case 'prompt': {
          const data = await startTurn(msg);
          replyOk(data);
          return;
        }
        case 'cancel': {
          const data = await cancelActiveTurn();
          replyOk(data);
          return;
        }
        case 'resolve_permission': {
          const pending = pendingPermissions.get(msg.id);
          if (!pending) {
            replyOk({ resolved: false });
            return;
          }
          pendingPermissions.delete(msg.id);
          syncPendingPermissionsState();
          sendAcpResponse(pending.rpcId, permissionResponseFor(pending.rawOptions, msg.approved ? 'allow' : 'reject'));
          replyOk({ resolved: true });
          return;
        }
        case 'steer': {
          if (!activeTurn || !state.acpSessionId) {
            replyOk({ outcome: 'idle', reason: 'no_active_turn' });
            return;
          }
          if (!state.steeringSupported) {
            replyOk({ outcome: 'unsupported', reason: 'Agent did not advertise ACP _session/steering support' });
            return;
          }
          try {
            const response = await sendAcpRequest('_session/steering', {
              sessionId: state.acpSessionId,
              prompt: [{ type: 'text', text: String(msg.prompt ?? '') }],
              _meta: { steering: { idleBehavior: 'promptRequired' } }
            }, 20_000);
            replyOk({ outcome: response?.outcome ?? 'idle', ...(response?.reason ? { reason: response.reason } : {}) });
          } catch (err) {
            if (err?.code === -32601 || /method not found|unsupported/i.test(extractErrorMessage(err))) {
              state.steeringSupported = false;
              persistState();
              replyOk({ outcome: 'unsupported', reason: extractErrorMessage(err) });
            } else {
              throw err;
            }
          }
          return;
        }
        case 'set_model': {
          const model = String(msg.model ?? '').trim();
          const modelOpt = findConfigOption(state.configOptions, opt => opt.id === 'model' || opt.category === 'model');
          if (modelOpt && typeof modelOpt.id === 'string') {
            const res = await applyConfigOption(modelOpt.id, model);
            state.currentModel = model;
            persistState();
            replyOk({ model, configOptions: res.configOptions });
            return;
          }
          await sendAcpRequest('session/set_model', { sessionId: state.acpSessionId, modelId: model }, 20_000);
          state.currentModel = model;
          persistState();
          replyOk({ model, configOptions: state.configOptions });
          return;
        }
        case 'set_config_option': {
          const res = await applyConfigOption(String(msg.key ?? ''), String(msg.value ?? ''));
          if (msg.key === 'reasoning_effort' || msg.key === 'effort') state.currentReasoningEffort = String(msg.value ?? '');
          if (msg.key === 'fast-mode' || msg.key === 'fast_mode') state.fastMode = String(msg.value ?? '') === 'on';
          persistState();
          replyOk(res);
          return;
        }
        case 'set_mode': {
          await applyMode(String(msg.mode ?? ''));
          replyOk({ mode: msg.mode });
          return;
        }
        case 'set_permission_mode': {
          permissionMode = String(msg.permissionMode ?? 'full-trust');
          await applyPermissionModeOnAcp().catch(() => {});
          replyOk({ permissionMode });
          return;
        }
        case 'set_risk_policy': {
          riskPolicy = msg.riskPolicy ?? null;
          replyOk({ ok: true });
          return;
        }
        case 'terminate': {
          await shutdownDaemon({
            reason: msg.reason ?? 'user_stop',
            discardSession: Boolean(msg.discardSession),
            markTerminated: true,
            notifySocket: socket,
            reqId
          });
          return;
        }
        default: {
          replyErr(`Unknown command type: ${String(msg.type)}`, 'UNKNOWN_COMMAND');
        }
      }
    } catch (err) {
      replyErr(err, err?.code);
    }
  }

  const server = createServer(socket => {
    clients.add(socket);
    const rl = readline.createInterface({ input: socket });
    rl.on('line', line => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try { msg = JSON.parse(trimmed); } catch { return; }
      void handleClientCommand(socket, msg);
    });
    const cleanup = () => {
      clients.delete(socket);
      attachedClients.delete(socket);
      rl.close();
      scheduleIdleTimerIfNeeded();
    };
    socket.once('close', cleanup);
    socket.once('error', cleanup);
  });

  server.on('error', err => {
    try {
      appendFileSync(join(sessionDir, 'daemon.log'), `[${nowIso()}] socket server error: ${extractErrorMessage(err)}\n`, { mode: 0o600 });
    } catch { /* ignore */ }
    process.exit(1);
  });

  server.listen(socketPath, () => {
    try { chmodSync(socketPath, 0o600); } catch { /* best-effort */ }
    scheduleIdleTimerIfNeeded();
  });

  process.on('SIGTERM', () => {
    void shutdownDaemon({ reason: 'sigterm', discardSession: false, markTerminated: true });
  });
  process.on('SIGINT', () => {
    void shutdownDaemon({ reason: 'sigint', discardSession: false, markTerminated: true });
  });
}

// ============================================================================
// Bridge mode: connects SSH stdio <-> daemon Unix socket; detaches cleanly on EOF
// ============================================================================

async function ensureDaemonSocket(sessionDir, attachOnly) {
  const socketPath = resolveSocketPath(sessionDir);
  try {
    return await tryConnectSocket(socketPath, 1_000);
  } catch {
    if (attachOnly) return null;
  }

  ensurePrivateDir(sessionDir);
  const daemonChild = spawn(process.execPath, [process.argv[1], 'daemon', '--dir', sessionDir], {
    detached: true,
    stdio: 'ignore',
    cwd: dirname(sessionDir)
  });
  daemonChild.unref();

  const deadline = Date.now() + SOCKET_CONNECT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      return await tryConnectSocket(socketPath, 500);
    } catch {
      await sleep(60);
    }
  }
  throw new Error('Timed out waiting for remote SSH session daemon socket');
}

async function runBridge(sessionDir, { attachOnly = false, afterSeq = 0 } = {}) {
  const statePath = join(sessionDir, 'state.json');
  const journalPath = join(sessionDir, 'events.jsonl');

  const socket = await ensureDaemonSocket(sessionDir, attachOnly);
  if (!socket) {
    // attachOnly when daemon is not running: deliver persisted state + journal snapshot without spawning.
    const persistedState = readJsonFile(statePath);
    const events = readJournalAfter(journalPath, afterSeq);
    process.stdout.write(`${JSON.stringify({ type: 'offline_snapshot', alive: false, state: persistedState, events })}\n`);
    process.exit(0);
    return;
  }

  let closed = false;
  const detachAndExit = (exitCode = 0) => {
    if (closed) return;
    closed = true;
    try {
      if (!socket.destroyed) {
        socket.write('{"type":"detach"}\n');
        socket.end();
      }
    } catch { /* ignore */ }
    setTimeout(() => process.exit(exitCode), 25).unref?.();
  };

  socket.on('data', chunk => {
    try { process.stdout.write(chunk); } catch { detachAndExit(0); }
  });
  socket.once('close', () => {
    if (!closed) {
      closed = true;
      process.exit(0);
    }
  });
  socket.once('error', () => {
    detachAndExit(1);
  });

  process.stdin.on('data', chunk => {
    if (!socket.destroyed) {
      try { socket.write(chunk); } catch { detachAndExit(0); }
    }
  });
  process.stdin.once('end', () => detachAndExit(0));
  process.stdin.once('close', () => detachAndExit(0));
  process.on('SIGINT', () => detachAndExit(0));
  process.on('SIGTERM', () => detachAndExit(0));
  process.on('SIGHUP', () => detachAndExit(0));
}

// ============================================================================
// One-shot control modes: terminate / cancel
// ============================================================================

async function runTerminate(sessionDir, { discardSession = false } = {}) {
  const socketPath = resolveSocketPath(sessionDir);
  const pidPath = join(sessionDir, 'host.pid');
  const statePath = join(sessionDir, 'state.json');

  let terminatedViaSocket = false;
  if (existsSync(socketPath)) {
    try {
      const socket = await tryConnectSocket(socketPath, 1_500);
      terminatedViaSocket = await new Promise(resolve => {
        let settled = false;
        const done = val => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try { socket.destroy(); } catch { /* ignore */ }
          resolve(val);
        };
        const timer = setTimeout(() => done(false), 5_000);
        const rl = readline.createInterface({ input: socket });
        rl.on('line', line => {
          try {
            const msg = JSON.parse(line);
            if (msg?.type === 'terminated') done(true);
          } catch { /* ignore */ }
        });
        socket.once('close', () => done(true));
        socket.once('error', () => done(false));
        socket.write(`${JSON.stringify({ type: 'terminate', reqId: 'term', discardSession })}\n`);
      });
    } catch { /* fallback to pid kill */ }
  }

  if (!terminatedViaSocket) {
    const pidInfo = readJsonFile(pidPath);
    const persistedState = readJsonFile(statePath);
    const acpPid = Number.isInteger(persistedState?.acpPid) && persistedState.acpPid > 0 ? persistedState.acpPid : null;
    const daemonPid = Number.isInteger(pidInfo?.pid) && pidInfo.pid > 0 ? pidInfo.pid : null;
    const killTarget = (pid, sig, group) => {
      if (!pid || !isPidAlive(pid)) return;
      if (group && process.platform !== 'win32') {
        try { process.kill(-pid, sig); return; } catch { /* fallback */ }
      }
      try { process.kill(pid, sig); } catch { /* ignore */ }
    };
    killTarget(acpPid, 'SIGTERM', true);
    killTarget(daemonPid, 'SIGTERM', false);
    if ((acpPid && isPidAlive(acpPid)) || (daemonPid && isPidAlive(daemonPid))) {
      await sleep(500);
      killTarget(acpPid, 'SIGKILL', true);
      killTarget(daemonPid, 'SIGKILL', false);
    }
    safeUnlink(socketPath);
    safeUnlink(pidPath);
    if (persistedState && typeof persistedState === 'object') {
      persistedState.status = 'terminated';
      persistedState.acpPid = null;
      persistedState.activeTurnId = null;
      if (discardSession) persistedState.acpSessionId = null;
      persistedState.updatedAt = nowIso();
      try { atomicWriteJson(statePath, persistedState); } catch { /* ignore */ }
    }
  }
  process.stdout.write('{"ok":true,"terminated":true}\n');
  process.exit(0);
}

async function runCancel(sessionDir, { reason = 'AgentDock interrupt' } = {}) {
  const socketPath = resolveSocketPath(sessionDir);
  if (!existsSync(socketPath)) {
    process.stdout.write('{"ok":true,"cancelled":false}\n');
    process.exit(0);
    return;
  }
  try {
    const socket = await tryConnectSocket(socketPath, 1_500);
    const result = await new Promise(resolve => {
      let settled = false;
      const done = val => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { socket.destroy(); } catch { /* ignore */ }
        resolve(val);
      };
      const timer = setTimeout(() => done({ ok: false, error: 'cancel timed out' }), 5_000);
      const rl = readline.createInterface({ input: socket });
      rl.on('line', line => {
        try {
          const msg = JSON.parse(line);
          if (msg?.type === 'ack' && msg.reqId === 'cancel') {
            done({ ok: Boolean(msg.ok), ...(msg.data ?? {}) });
          }
        } catch { /* ignore */ }
      });
      socket.once('close', () => done({ ok: true, cancelled: false }));
      socket.once('error', err => done({ ok: false, error: extractErrorMessage(err) }));
      socket.write(`${JSON.stringify({ type: 'cancel', reqId: 'cancel', reason })}\n`);
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exit(result.ok ? 0 : 1);
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: extractErrorMessage(err) })}\n`);
    process.exit(1);
  }
}

// ============================================================================
// Main entry
// ============================================================================

const { mode, opts } = parseCliArgs(process.argv);
if (!opts.dir) {
  process.stderr.write('Missing required --dir <sessionDir>\n');
  process.exit(2);
}

if (mode === 'daemon') {
  runDaemon(opts.dir).catch(err => {
    process.stderr.write(`${extractErrorMessage(err)}\n`);
    process.exit(1);
  });
} else if (mode === 'bridge') {
  runBridge(opts.dir, { attachOnly: Boolean(opts.attachOnly), afterSeq: opts.afterSeq ?? 0 }).catch(err => {
    process.stderr.write(`${extractErrorMessage(err)}\n`);
    process.exit(1);
  });
} else if (mode === 'terminate') {
  runTerminate(opts.dir, { discardSession: Boolean(opts.discardSession) }).catch(err => {
    process.stderr.write(`${extractErrorMessage(err)}\n`);
    process.exit(1);
  });
} else if (mode === 'cancel') {
  runCancel(opts.dir, { reason: opts.reason }).catch(err => {
    process.stderr.write(`${extractErrorMessage(err)}\n`);
    process.exit(1);
  });
} else {
  process.stderr.write(`Unknown mode: ${mode}\n`);
  process.exit(2);
}
