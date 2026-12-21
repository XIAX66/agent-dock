import { createHash } from 'node:crypto';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import type {
  AgentConfig,
  PermissionMode,
  SessionEngineMeta,
  SshRemoteConnectionState,
  ToolRiskPolicy
} from '@agent-dock/agent-dock-shared';
import {
  ACP_CONTROL_TIMEOUT_MS,
  AcpControlTimeoutError,
  findFastModeConfigOption,
  normalizeAcpxEvent,
  parseFastModeOptionValue,
  resolveFastModeTargetValue,
  type AcpSteerResult,
  type NormalizedDriverEvent
} from './index.js';
import {
  REMOTE_PATH_PREFIX,
  resolveSshAgentSpec,
  sanitizeRemoteHostId,
  shellQuote,
  sshBaseArgs
} from './ssh-agent.js';

const HOST_SCRIPT_MISSING_EXIT_CODE = 42;
const DEFAULT_RECONNECT_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000];
const DEFAULT_UNREACHABLE_AFTER_ATTEMPTS = 3;
const CURSOR_CHECKPOINT_INTERVAL_MS = 350;
const CURSOR_CHECKPOINT_EVENT_BATCH = 16;

/**
 * Sentinel error thrown ONLY when `SshDetachedAcpDriver.detach()` unwinds an in-flight
 * `send()` or `attachTurn()` cleanly during local AgentDock shutdown/restart.
 * Callers (`AgentDockRuntime`) treat this as a clean detach rather than failure/cancellation.
 */
export class SshSessionDetachedError extends Error {
  readonly code = 'SSH_SESSION_DETACHED';
  constructor(message = 'SSH remote session detached cleanly while remote task continues running') {
    super(message);
    this.name = 'SshSessionDetachedError';
  }
}

/**
 * Thrown when reattaching to a previously detached turn reveals that the remote host daemon
 * died mid-turn (e.g., devbox reboot or OOM) with no terminal turn record in its journal.
 */
export class SshRemoteHostLostError extends Error {
  readonly code = 'SSH_REMOTE_HOST_LOST';
  constructor(message = '远端托管进程已退出，未能恢复此轮任务') {
    super(message);
    this.name = 'SshRemoteHostLostError';
  }
}

export interface SshDetachedTransportOptions {
  /** Override the local SSH executable (defaults to `'ssh'`). */
  sshCommand?: string;
  /** Custom argument builder for running a remote POSIX shell script on `host`. */
  buildSshArgs?: (host: string, remoteShellScript: string) => string[];
  /** Override remote base directory (defaults to `"$HOME/.agentdock"` inside remote POSIX shell). */
  remoteBaseDir?: string;
  /** Override remote ACP executable instead of `npx -y <package>` (used in tests or custom setups). */
  remoteAdapterCommand?: { command: string; args: string[] };
  /** Exponential backoff schedule (ms) used when reconnecting after transient SSH drops. */
  reconnectDelaysMs?: number[];
  /** Consecutive reconnect failures before switching `remoteConnectionState` to `'unreachable'`. */
  unreachableAfterAttempts?: number;
  /** Remote daemon idle timeout (ms) when no turn is active and no client is attached. */
  remoteIdleTimeoutMs?: number;
  /** Override bundled `ssh-session-host.mjs` path (defaults to `agents/ssh-session-host.mjs`). */
  hostScriptPath?: string;
}

export interface SshDetachedDriverEvent extends NormalizedDriverEvent {
  /** When true on `engine_meta`, persist metadata quietly without emitting a noisy status event. */
  silent?: boolean;
}

export interface SshDetachedAcpDriverOptions {
  sessionId: string;
  sshHost: string;
  remoteCwd: string;
  localCwd?: string;
  initialMeta?: SessionEngineMeta | null;
  resumeSessionId?: string;
  controlTimeoutMs?: number;
  transport?: SshDetachedTransportOptions;
  onEvent(event: SshDetachedDriverEvent): void;
  onExit?(code: number | null, signal: NodeJS.Signals | null): void;
}

interface RemoteJournalEntry {
  seq: number;
  turnId?: string | null;
  ts?: string;
  kind: string;
  data?: any;
}

interface RemoteTurnSnapshot {
  turnId: string;
  status: 'running' | 'completed' | 'cancelled' | 'failed';
  stopReason?: string;
  error?: string;
  startedAt?: string;
  finishedAt?: string;
  startSeq?: number;
  endSeq?: number;
}

interface RemoteDaemonState {
  hostId?: string;
  status?: string;
  pid?: number | null;
  acpPid?: number | null;
  acpSessionId?: string | null;
  steeringSupported?: boolean;
  configOptions?: Array<Record<string, any>>;
  models?: { currentModelId?: string; availableModelIds?: string[] } | null;
  currentModel?: string | null;
  currentReasoningEffort?: string | null;
  fastMode?: boolean | null;
  title?: string | null;
  activeTurnId?: string | null;
  lastSeq?: number;
  turns?: Record<string, RemoteTurnSnapshot>;
  pendingPermissions?: Array<{ id: string; toolCallId?: string; title?: string; options?: unknown[]; turnId?: string | null }>;
  sessionRebuilt?: boolean;
  updatedAt?: string;
}

let cachedHostScript: { path: string; content: string; hash: string } | undefined;

export function resolveSshHostScriptPath(overridePath?: string): string {
  if (overridePath) return overridePath;
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const adjacent = join(moduleDir, 'agents', 'ssh-session-host.mjs');
  if (existsSync(adjacent)) return adjacent;
  return join(moduleDir, '..', 'agents', 'ssh-session-host.mjs');
}

function loadHostScript(overridePath?: string): { path: string; content: string; hash: string } {
  const path = resolveSshHostScriptPath(overridePath);
  if (cachedHostScript && cachedHostScript.path === path) return cachedHostScript;
  const content = readFileSync(path, 'utf8');
  const hash = createHash('sha256').update(content).digest('hex').slice(0, 12);
  cachedHostScript = { path, content, hash };
  return cachedHostScript;
}

function remotePathsExpression(hostId: string, scriptHash: string, remoteBaseDir?: string): {
  baseExpr: string;
  scriptExpr: string;
  sessionDirExpr: string;
} {
  const baseExpr = remoteBaseDir ? shellQuote(remoteBaseDir) : '"$HOME/.agentdock"';
  return {
    baseExpr,
    scriptExpr: `${baseExpr}/ssh-bridge/host-${scriptHash}.mjs`,
    sessionDirExpr: `${baseExpr}/ssh-sessions/${hostId}`
  };
}

function buildSshSpawn(
  host: string,
  remoteShellScript: string,
  localCwd: string,
  transport?: SshDetachedTransportOptions
): { command: string; args: string[]; cwd: string } {
  const command = transport?.sshCommand ?? 'ssh';
  const args = transport?.buildSshArgs
    ? transport.buildSshArgs(host, remoteShellScript)
    : [...sshBaseArgs(host), remoteShellScript];
  return { command, args, cwd: localCwd };
}

function meaningfulSshStderr(lines: string[]): string {
  return lines
    .map(line => line.trim())
    .filter(line => line
      && !/^WARNING:\s*$/.test(line)
      && !/^To increase the performance of the tunnel/i.test(line)
      && !/^please see https:\/\/cloud\.google\.com\/iap\//i.test(line)
      && !/^Warning: Permanently added .* known hosts/i.test(line))
    .slice(-4)
    .join('\n')
    .trim();
}

function runOneShotSsh(
  host: string,
  remoteShellScript: string,
  options: {
    localCwd?: string;
    stdinText?: string;
    timeoutMs?: number;
    transport?: SshDetachedTransportOptions;
  } = {}
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean; error?: string }> {
  return new Promise(resolve => {
    const spec = buildSshSpawn(host, remoteShellScript, options.localCwd ?? process.cwd(), options.transport);
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let child: ChildProcessWithoutNullStreams;
    const finish = (result: { code: number | null; stdout: string; stderr: string; timedOut: boolean; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    try {
      child = spawn(spec.command, spec.args, { cwd: spec.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: null, stdout, stderr, timedOut: false, error: error instanceof Error ? error.message : String(error) });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }, options.timeoutMs ?? 20_000);
    timer.unref?.();
    child.stdin.on('error', () => undefined);
    if (options.stdinText !== undefined) {
      child.stdin.end(options.stdinText);
    } else {
      child.stdin.end();
    }
    child.stdout.on('data', chunk => { if (stdout.length < 256 * 1024) stdout += String(chunk); });
    child.stderr.on('data', chunk => { if (stderr.length < 64 * 1024) stderr += String(chunk); });
    child.once('error', error => finish({ code: null, stdout, stderr, timedOut, error: error.message }));
    child.once('close', code => finish({ code, stdout, stderr, timedOut }));
  });
}

async function uploadHostScript(
  host: string,
  hostId: string,
  localCwd: string,
  transport?: SshDetachedTransportOptions
): Promise<void> {
  const script = loadHostScript(transport?.hostScriptPath);
  const paths = remotePathsExpression(hostId, script.hash, transport?.remoteBaseDir);
  const cmd = `${REMOTE_PATH_PREFIX} base=${paths.baseExpr}; script=${paths.scriptExpr}; mkdir -p "$base/ssh-bridge" && (chmod 700 "$base" "$base/ssh-bridge" 2>/dev/null || true); tmp="$script.tmp.$$"; cat > "$tmp" && chmod 600 "$tmp" && mv -f "$tmp" "$script"`;
  const res = await runOneShotSsh(host, cmd, {
    localCwd,
    stdinText: script.content,
    timeoutMs: 25_000,
    transport
  });
  if (res.code !== 0 || res.error || res.timedOut) {
    const detail = res.timedOut
      ? '上传远端托管脚本超时'
      : (res.error || meaningfulSshStderr(res.stderr.split('\n')) || `ssh exited with ${res.code ?? 'unknown'}`);
    throw new Error(`部署远端 SSH 托管脚本失败：${detail}`);
  }
}

/**
 * Terminate a remote detached SSH session daemon even when no local driver instance
 * is currently in memory (e.g., user stops or archives an idle/reconnecting SSH session).
 */
export async function terminateRemoteSshSession(options: {
  sshHost: string;
  sessionId: string;
  remoteHostId?: string;
  discardSession?: boolean;
  localCwd?: string;
  transport?: SshDetachedTransportOptions;
}): Promise<void> {
  const hostId = sanitizeRemoteHostId(options.remoteHostId || options.sessionId);
  const script = loadHostScript(options.transport?.hostScriptPath);
  const paths = remotePathsExpression(hostId, script.hash, options.transport?.remoteBaseDir);
  const discardFlag = options.discardSession ? ' --discard-session' : '';
  const cmd = `${REMOTE_PATH_PREFIX} if [ -f ${paths.scriptExpr} ]; then node ${paths.scriptExpr} terminate --dir ${paths.sessionDirExpr}${discardFlag}; else exit 0; fi`;
  await runOneShotSsh(options.sshHost, cmd, {
    localCwd: options.localCwd ?? process.cwd(),
    timeoutMs: 15_000,
    transport: options.transport
  }).catch(() => undefined);
}

/**
 * Cancel an active turn on a remote detached SSH session via one-shot SSH control command.
 */
export async function cancelRemoteSshSession(options: {
  sshHost: string;
  sessionId: string;
  remoteHostId?: string;
  reason?: string;
  localCwd?: string;
  transport?: SshDetachedTransportOptions;
}): Promise<void> {
  const hostId = sanitizeRemoteHostId(options.remoteHostId || options.sessionId);
  const script = loadHostScript(options.transport?.hostScriptPath);
  const paths = remotePathsExpression(hostId, script.hash, options.transport?.remoteBaseDir);
  const reasonFlag = options.reason ? ` --reason ${shellQuote(options.reason)}` : '';
  const cmd = `${REMOTE_PATH_PREFIX} if [ -f ${paths.scriptExpr} ]; then node ${paths.scriptExpr} cancel --dir ${paths.sessionDirExpr}${reasonFlag}; else exit 0; fi`;
  await runOneShotSsh(options.sshHost, cmd, {
    localCwd: options.localCwd ?? process.cwd(),
    timeoutMs: 15_000,
    transport: options.transport
  }).catch(() => undefined);
}

function normalizeRemoteAcpUpdate(message: unknown): NormalizedDriverEvent | undefined {
  if (!message || typeof message !== 'object') return undefined;
  const raw = message as Record<string, any>;
  const update = raw.params?.update ?? raw.update ?? raw;
  const kind = update?.sessionUpdate ?? raw.tag ?? raw.type;
  if (kind === 'session_info_update' || kind === 'config_option_update' || kind === 'current_mode_update' || kind === 'user_message_chunk' || kind === 'user_message') {
    return undefined;
  }
  if (kind === 'usage_update') {
    return normalizeAcpxEvent({
      tag: 'usage_update',
      used: update.used,
      size: update.size,
      cost: update.cost,
      breakdown: update._meta?.usage ?? update.breakdown
    });
  }
  return normalizeAcpxEvent(message);
}

interface BridgeConnection {
  child: ChildProcessWithoutNullStreams;
  rl: readline.Interface;
  stderrLines: string[];
  closed: Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>;
  write(msg: Record<string, unknown>): void;
  close(): Promise<void>;
}

/**
 * Local driver for SSH remote ACP sessions backed by a detached per-session daemon
 * on the remote host (`ssh-session-host.mjs`).
 *
 * Key properties:
 * - `detach()` cleanly closes the local SSH bridge WITHOUT cancelling or killing the remote ACP task;
 * - `attachTurn()` reattaches after local AgentDock restart or network drop, replaying all missed
 *   events strictly after `remoteSeq` and seamlessly following live output until completion;
 * - `interrupt()` sends ACP `session/cancel` to the remote host;
 * - `stop()` sends `terminate` to cleanly stop the remote ACP child & host daemon.
 */
export class SshDetachedAcpDriver {
  private readonly hostId: string;
  private readonly controlTimeoutMs: number;
  private readonly reconnectDelaysMs: number[];
  private readonly unreachableAfterAttempts: number;
  private readonly localCwd: string;
  private bridge?: BridgeConnection;
  private nextReqId = 1;
  private readonly pendingAcks = new Map<string, { resolve(data: any): void; reject(err: Error): void }>();
  private meta: SessionEngineMeta;
  private permissionMode: PermissionMode;
  private riskPolicy?: ToolRiskPolicy;
  private cachedConfigOptions?: Array<Record<string, any>>;
  private steeringSupported?: boolean;
  private reportedTitle?: string;
  private sessionRebuiltOnLastStart = false;
  private lastRemoteSeq: number;
  private lastCheckpointedSeq: number;
  private lastCheckpointAt = 0;
  private eventsSinceCheckpoint = 0;
  private activeTurnId?: string;
  private activeTurnWaiter?: {
    turnId: string;
    resolve(): void;
    reject(err: Error): void;
  };
  private turnTerminalOutcomes = new Map<string, RemoteTurnSnapshot>();
  private detaching = false;
  private stopping = false;
  private cancelRequested = false;
  private reconnectWake?: () => void;
  private lastAttachedState?: RemoteDaemonState;

  constructor(
    readonly agent: AgentConfig & { reasoningEffort?: string },
    private readonly options: SshDetachedAcpDriverOptions
  ) {
    this.hostId = sanitizeRemoteHostId(options.initialMeta?.remoteHostId || options.sessionId);
    this.localCwd = options.localCwd ?? process.cwd();
    this.permissionMode = agent.permissionMode;
    this.controlTimeoutMs = options.controlTimeoutMs ?? Math.min(Math.max(1_000, agent.timeout * 1_000), ACP_CONTROL_TIMEOUT_MS);
    this.reconnectDelaysMs = options.transport?.reconnectDelaysMs?.length
      ? options.transport.reconnectDelaysMs
      : DEFAULT_RECONNECT_DELAYS_MS;
    this.unreachableAfterAttempts = options.transport?.unreachableAfterAttempts ?? DEFAULT_UNREACHABLE_AFTER_ATTEMPTS;
    this.lastRemoteSeq = typeof options.initialMeta?.remoteSeq === 'number' && options.initialMeta.remoteSeq >= 0
      ? Math.floor(options.initialMeta.remoteSeq)
      : 0;
    this.lastCheckpointedSeq = this.lastRemoteSeq;
    this.meta = {
      ...(options.initialMeta ?? {}),
      sshDetached: true,
      remoteHostId: this.hostId,
      remoteSeq: this.lastRemoteSeq
    };
  }

  getEngineMeta(): SessionEngineMeta {
    return {
      ...this.meta,
      sshDetached: true,
      remoteHostId: this.hostId,
      remoteSeq: this.lastRemoteSeq
    };
  }

  getConfigOptions(): Array<Record<string, any>> | undefined {
    return this.cachedConfigOptions;
  }

  getCurrentModel(): string | undefined {
    return this.agent.model;
  }

  getCurrentReasoningEffort(): string | undefined {
    return this.agent.reasoningEffort;
  }

  supportsMidTurnSteering(): boolean | undefined {
    return this.steeringSupported;
  }

  consumeSessionRebuilt(): boolean {
    const rebuilt = this.sessionRebuiltOnLastStart;
    this.sessionRebuiltOnLastStart = false;
    return rebuilt;
  }

  setRiskPolicy(policy?: ToolRiskPolicy): void {
    this.riskPolicy = policy;
    if (this.bridge) {
      void this.sendControl('set_risk_policy', { riskPolicy: policy ?? null }).catch(() => undefined);
    }
  }

  setPermissionMode(mode: PermissionMode): void {
    this.permissionMode = mode;
    if (this.bridge) {
      void this.sendControl('set_permission_mode', { permissionMode: mode }).catch(() => undefined);
    }
  }

  private emitEngineMeta(patch: Partial<SessionEngineMeta>, silent = false): void {
    const next: SessionEngineMeta = {
      ...this.meta,
      ...patch,
      sshDetached: true,
      remoteHostId: this.hostId,
      remoteSeq: this.lastRemoteSeq
    };
    if (patch.remoteError === undefined && Object.hasOwn(patch, 'remoteError')) {
      delete next.remoteError;
    }
    if (patch.remoteTurnId === undefined && Object.hasOwn(patch, 'remoteTurnId')) {
      delete next.remoteTurnId;
    }
    this.meta = next;
    this.lastCheckpointedSeq = this.lastRemoteSeq;
    this.lastCheckpointAt = Date.now();
    this.eventsSinceCheckpoint = 0;
    this.options.onEvent({
      type: 'engine_meta',
      data: {
        ...next,
        ...(Object.hasOwn(patch, 'remoteTurnId') && patch.remoteTurnId === undefined ? { remoteTurnId: undefined } : {}),
        ...(Object.hasOwn(patch, 'remoteError') && patch.remoteError === undefined ? { remoteError: undefined } : {}),
        ...(Object.hasOwn(patch, 'remoteAcpSessionId') && patch.remoteAcpSessionId === undefined ? { remoteAcpSessionId: undefined } : {})
      },
      silent
    });
  }

  private maybeCheckpointCursor(): void {
    this.eventsSinceCheckpoint += 1;
    const nowMs = Date.now();
    if (
      this.lastRemoteSeq > this.lastCheckpointedSeq
      && (this.eventsSinceCheckpoint >= CURSOR_CHECKPOINT_EVENT_BATCH || nowMs - this.lastCheckpointAt >= CURSOR_CHECKPOINT_INTERVAL_MS)
    ) {
      this.emitEngineMeta({ remoteLastSeenAt: new Date(nowMs).toISOString() }, true);
    }
  }

  private updateFromDaemonState(state: RemoteDaemonState | null | undefined, connectionState: SshRemoteConnectionState): void {
    if (!state) return;
    this.lastAttachedState = state;
    if (Array.isArray(state.configOptions) && state.configOptions.length > 0) {
      this.cachedConfigOptions = state.configOptions;
    }
    if (typeof state.steeringSupported === 'boolean') {
      this.steeringSupported = state.steeringSupported;
    }
    if (state.sessionRebuilt) {
      this.sessionRebuiltOnLastStart = true;
    }
    if (state.title && state.title !== this.reportedTitle) {
      this.reportedTitle = state.title;
      this.options.onEvent({ type: 'session_title', data: { title: state.title } });
    }
    if (state.turns && typeof state.turns === 'object') {
      for (const [turnId, turn] of Object.entries(state.turns)) {
        if (turn && (turn.status === 'completed' || turn.status === 'cancelled' || turn.status === 'failed')) {
          this.turnTerminalOutcomes.set(turnId, turn);
        }
      }
    }
    this.emitEngineMeta({
      ...(state.acpSessionId ? { remoteAcpSessionId: state.acpSessionId } : {}),
      ...(state.activeTurnId ? { remoteTurnId: state.activeTurnId } : {}),
      remoteConnectionState: connectionState,
      remoteLastSeenAt: new Date().toISOString(),
      remoteError: undefined
    });
  }

  private buildInitConfig(discardSession = false): Record<string, unknown> {
    const spec = resolveSshAgentSpec(this.agent, this.options.sshHost, this.options.remoteCwd, { localCwd: this.localCwd });
    const override = this.options.transport?.remoteAdapterCommand;
    return {
      hostId: this.hostId,
      agentId: this.agent.id,
      adapterPackage: spec.adapterPackage,
      ...(override ? { command: override.command, args: override.args } : {}),
      cwd: spec.remoteCwd ?? this.options.remoteCwd,
      env: spec.forwardedEnv,
      ...(this.agent.systemPrompt ? { systemPrompt: this.agent.systemPrompt } : {}),
      ...(this.agent.model ? { model: this.agent.model } : {}),
      ...(this.agent.reasoningEffort ? { reasoningEffort: this.agent.reasoningEffort } : {}),
      ...(typeof this.agent.fastMode === 'boolean' ? { fastMode: this.agent.fastMode } : {}),
      permissionMode: this.permissionMode,
      ...(this.riskPolicy ? { riskPolicy: this.riskPolicy } : {}),
      ...(this.options.resumeSessionId || this.meta.remoteAcpSessionId
        ? { resumeSessionId: this.meta.remoteAcpSessionId ?? this.options.resumeSessionId }
        : {}),
      ...(discardSession ? { discardSession: true } : {}),
      ...(this.options.transport?.remoteIdleTimeoutMs !== undefined
        ? { idleTimeoutMs: this.options.transport.remoteIdleTimeoutMs }
        : {})
    };
  }

  private spawnBridge(options: { attachOnly?: boolean; afterSeq?: number } = {}): BridgeConnection {
    const script = loadHostScript(this.options.transport?.hostScriptPath);
    const paths = remotePathsExpression(this.hostId, script.hash, this.options.transport?.remoteBaseDir);
    const attachFlags = options.attachOnly
      ? ` --attach-only --after-seq ${Math.max(0, Math.floor(options.afterSeq ?? this.lastRemoteSeq))}`
      : '';
    const remoteCmd = `${REMOTE_PATH_PREFIX} if [ -f ${paths.scriptExpr} ]; then exec node ${paths.scriptExpr} bridge --dir ${paths.sessionDirExpr}${attachFlags}; else exit ${HOST_SCRIPT_MISSING_EXIT_CODE}; fi`;
    const spawnSpec = buildSshSpawn(this.options.sshHost, remoteCmd, this.localCwd, this.options.transport);
    const child = spawn(spawnSpec.command, spawnSpec.args, {
      cwd: spawnSpec.cwd,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const stderrLines: string[] = [];
    child.stdin.on('error', () => undefined);
    child.stderr.on('data', chunk => {
      for (const l of String(chunk).split('\n')) {
        const trimmed = l.trim();
        if (trimmed) {
          stderrLines.push(trimmed);
          if (stderrLines.length > 40) stderrLines.shift();
        }
      }
    });
    const rl = readline.createInterface({ input: child.stdout });
    let closedResolved = false;
    const rlClosed = new Promise<void>(resolve => {
      rl.once('close', resolve);
    });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>(resolve => {
      const done = (res: { code: number | null; signal: NodeJS.Signals | null; error?: Error }) => {
        if (closedResolved) return;
        closedResolved = true;
        resolve(res);
      };
      child.once('error', error => {
        rl.close();
        done({ code: null, signal: null, error });
      });
      child.once('close', (code, signal) => {
        void rlClosed.then(() => done({ code, signal }));
      });
    });
    const conn: BridgeConnection = {
      child,
      rl,
      stderrLines,
      closed,
      write: msg => {
        if (!child.stdin.destroyed) {
          child.stdin.write(`${JSON.stringify(msg)}\n`);
        }
      },
      close: async () => {
        try {
          if (!child.stdin.destroyed) {
            child.stdin.write('{"type":"detach"}\n');
            child.stdin.end();
          }
        } catch { /* ignore */ }
        if (child.exitCode === null && child.signalCode === null) {
          await Promise.race([
            closed,
            new Promise<void>(resolve => {
              const t = setTimeout(() => {
                try { child.kill('SIGTERM'); } catch { /* ignore */ }
                resolve();
              }, 800);
              t.unref?.();
            })
          ]);
        }
      }
    };
    return conn;
  }

  private rejectAllPendingAcks(reason: Error): void {
    for (const [reqId, pending] of [...this.pendingAcks.entries()]) {
      this.pendingAcks.delete(reqId);
      pending.reject(reason);
    }
  }

  private sendControl(type: string, payload: Record<string, unknown> = {}, timeoutMs = this.controlTimeoutMs): Promise<any> {
    const conn = this.bridge;
    if (!conn) return Promise.reject(new Error('SSH bridge is not connected'));
    const reqId = `req-${this.nextReqId++}`;
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.pendingAcks.delete(reqId);
        reject(new AcpControlTimeoutError(type, timeoutMs));
      }, timeoutMs);
      timer.unref?.();
      this.pendingAcks.set(reqId, {
        resolve: data => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(data);
        },
        reject: err => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });
      try {
        conn.write({ type, reqId, ...payload });
      } catch (err) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pendingAcks.delete(reqId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private processJournalEntry(entry: RemoteJournalEntry): void {
    if (!entry || typeof entry.seq !== 'number') return;
    if (entry.seq <= this.lastRemoteSeq) return;
    this.lastRemoteSeq = entry.seq;

    if (entry.kind === 'acp_update') {
      const normalized = normalizeRemoteAcpUpdate(entry.data);
      if (normalized) {
        this.options.onEvent(normalized);
      }
      this.maybeCheckpointCursor();
      return;
    }

    if (entry.kind === 'permission_request' && entry.data) {
      this.options.onEvent({ type: 'permission_request', data: entry.data });
      this.emitEngineMeta({ remoteLastSeenAt: entry.ts ?? new Date().toISOString() }, true);
      return;
    }

    if (entry.kind === 'session_title' && typeof entry.data?.title === 'string') {
      const title = entry.data.title.trim();
      if (title && title !== this.reportedTitle) {
        this.reportedTitle = title;
        this.options.onEvent({ type: 'session_title', data: { title } });
      }
      this.maybeCheckpointCursor();
      return;
    }

    if (entry.kind === 'turn_usage' && entry.data) {
      this.options.onEvent({ type: 'turn_usage', data: entry.data });
      this.maybeCheckpointCursor();
      return;
    }

    if (entry.kind === 'error' && entry.data) {
      this.options.onEvent({ type: 'error', data: entry.data });
      this.maybeCheckpointCursor();
      return;
    }

    if (entry.kind === 'turn_finished' && entry.data) {
      const turnId = String(entry.data.turnId ?? entry.turnId ?? '');
      const status = entry.data.status as RemoteTurnSnapshot['status'];
      const snapshot: RemoteTurnSnapshot = {
        turnId,
        status,
        ...(typeof entry.data.stopReason === 'string' ? { stopReason: entry.data.stopReason } : {}),
        ...(typeof entry.data.error === 'string' ? { error: entry.data.error } : {})
      };
      if (turnId) {
        this.turnTerminalOutcomes.set(turnId, snapshot);
      }
      if (typeof entry.data.title === 'string' && entry.data.title.trim() && entry.data.title.trim() !== this.reportedTitle) {
        this.reportedTitle = entry.data.title.trim();
        this.options.onEvent({ type: 'session_title', data: { title: this.reportedTitle } });
      }
      this.emitEngineMeta({ remoteTurnId: undefined, remoteLastSeenAt: entry.ts ?? new Date().toISOString() }, true);
      this.settleActiveTurnIfMatches(turnId, snapshot);
      return;
    }

    this.maybeCheckpointCursor();
  }

  private settleActiveTurnIfMatches(turnId: string, snapshot: RemoteTurnSnapshot): void {
    const waiter = this.activeTurnWaiter;
    if (!waiter || waiter.turnId !== turnId) return;
    this.activeTurnWaiter = undefined;
    if (this.activeTurnId === turnId) this.activeTurnId = undefined;
    if (snapshot.status === 'failed') {
      waiter.reject(new Error(snapshot.error || 'Remote ACP turn failed'));
      return;
    }
    this.options.onEvent({
      type: 'completed',
      data: { stopReason: snapshot.stopReason ?? (snapshot.status === 'cancelled' ? 'cancelled' : 'end_turn') }
    });
    waiter.resolve();
  }

  private async openBridgeAndAttach(options: { attachOnly: boolean; initConfig?: Record<string, unknown> }): Promise<{
    alive: boolean;
    state: RemoteDaemonState | null;
  }> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const conn = this.spawnBridge({ attachOnly: options.attachOnly, afterSeq: this.lastRemoteSeq });
      let offlineSnapshot: { state: RemoteDaemonState | null; events: RemoteJournalEntry[] } | undefined;
      let sawFirstFrame = false;

      const offlineOrFirstFrame = new Promise<'live' | 'offline' | 'missing_script'>((resolve, reject) => {
        let done = false;
        let pingId: string | undefined;
        const finish = (outcome: 'live' | 'offline' | 'missing_script' | Error) => {
          if (done) return;
          done = true;
          if (pingId) this.pendingAcks.delete(pingId);
          if (outcome instanceof Error) reject(outcome);
          else resolve(outcome);
        };

        conn.rl.on('line', line => {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith('{')) return;
          let msg: any;
          try { msg = JSON.parse(trimmed); } catch { return; }

          if (msg.type === 'offline_snapshot') {
            sawFirstFrame = true;
            offlineSnapshot = {
              state: msg.state ?? null,
              events: Array.isArray(msg.events) ? msg.events : []
            };
            finish('offline');
            return;
          }

          if (msg.type === 'event' && msg.entry) {
            sawFirstFrame = true;
            this.processJournalEntry(msg.entry as RemoteJournalEntry);
            return;
          }

          if (msg.type === 'attached') {
            sawFirstFrame = true;
            const pending = msg.reqId ? this.pendingAcks.get(msg.reqId) : undefined;
            if (pending && msg.reqId) {
              this.pendingAcks.delete(msg.reqId);
              pending.resolve({ state: msg.state });
            }
            return;
          }

          if (msg.type === 'ack' && msg.reqId) {
            sawFirstFrame = true;
            const pending = this.pendingAcks.get(msg.reqId);
            if (pending) {
              this.pendingAcks.delete(msg.reqId);
              if (msg.ok) pending.resolve(msg.data ?? {});
              else pending.reject(new Error(msg.error || 'Remote SSH host request failed'));
            }
            return;
          }

          if (msg.type === 'terminated') {
            sawFirstFrame = true;
            if (msg.reqId) {
              const pending = this.pendingAcks.get(msg.reqId);
              if (pending) {
                this.pendingAcks.delete(msg.reqId);
                pending.resolve({ terminated: true });
              }
            }
            return;
          }

          if (msg.type === 'pong' && msg.reqId) {
            sawFirstFrame = true;
            const pending = this.pendingAcks.get(msg.reqId);
            if (pending) {
              this.pendingAcks.delete(msg.reqId);
              pending.resolve({ ts: msg.ts });
            }
          }
        });

        void conn.closed.then(closed => {
          if (this.bridge === conn) {
            this.bridge = undefined;
          }
          const detail = closed.error?.message || meaningfulSshStderr(conn.stderrLines) || `SSH bridge closed (code=${closed.code ?? 'null'})`;

          if (!sawFirstFrame) {
            if (closed.code === HOST_SCRIPT_MISSING_EXIT_CODE) {
              finish('missing_script');
            } else {
              finish(new Error(detail));
            }
            this.rejectAllPendingAcks(new Error(detail));
            return;
          }

          this.rejectAllPendingAcks(new Error(detail));

          // Bridge disconnected after being live: if a turn is active and we aren't detaching/stopping,
          // let the active turn loop handle reconnect instead of crashing!
          if (!this.detaching && !this.stopping && this.activeTurnId) {
            this.emitEngineMeta({ remoteConnectionState: 'reconnecting', remoteError: detail });
            this.wakeReconnect();
          } else if (!this.detaching && !this.stopping && !this.activeTurnId) {
            this.emitEngineMeta({ remoteConnectionState: 'detached' }, true);
          }
        });

        // Probe immediately by sending ping: if remote emitted offline_snapshot it exits cleanly;
        // if live, it replies pong and we transition to interactive init/attach!
        try {
          pingId = `ping-${this.nextReqId++}`;
          this.pendingAcks.set(pingId, {
            resolve: () => finish('live'),
            reject: err => {
              if (!done) finish(err);
            }
          });
          conn.write({ type: 'ping', reqId: pingId });
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      });

      const phase = await offlineOrFirstFrame;
      if (phase === 'missing_script') {
        if (attempt === 0) {
          await uploadHostScript(this.options.sshHost, this.hostId, this.localCwd, this.options.transport);
          continue;
        }
        throw new Error('远端 SSH 托管脚本部署后仍不可用');
      }

      if (phase === 'offline') {
        await conn.closed;
        for (const entry of offlineSnapshot?.events ?? []) {
          this.processJournalEntry(entry);
        }
        if (offlineSnapshot?.state) {
          this.updateFromDaemonState(offlineSnapshot.state, 'detached');
        }
        return { alive: false, state: offlineSnapshot?.state ?? null };
      }

      // Bridge is live!
      this.bridge = conn;
      if (!options.attachOnly && options.initConfig) {
        const initRes = await this.sendControl('init', { config: options.initConfig }, Math.max(this.controlTimeoutMs, 65_000));
        if (initRes?.state) {
          this.updateFromDaemonState(initRes.state as RemoteDaemonState, 'connected');
        }
      }
      const attachRes = await this.sendControl('attach', { afterSeq: this.lastRemoteSeq }, Math.max(this.controlTimeoutMs, 30_000));
      const state = (attachRes?.state ?? this.lastAttachedState ?? null) as RemoteDaemonState | null;
      this.updateFromDaemonState(state, 'connected');
      return { alive: true, state };
    }
    throw new Error('无法建立远端 SSH 托管连接');
  }

  async start(): Promise<void> {
    this.detaching = false;
    this.stopping = false;
    this.cancelRequested = false;
    this.sessionRebuiltOnLastStart = false;
    if (this.bridge) return;
    await this.openBridgeAndAttach({
      attachOnly: false,
      initConfig: this.buildInitConfig(false)
    });
  }

  private sleepInterruptible(ms: number): Promise<void> {
    return new Promise(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (this.reconnectWake === finish) this.reconnectWake = undefined;
        resolve();
      };
      const timer = setTimeout(finish, ms);
      timer.unref?.();
      this.reconnectWake = finish;
    });
  }

  private wakeReconnect(): void {
    this.reconnectWake?.();
  }

  reconnectNow(): void {
    this.wakeReconnect();
  }

  private async waitForTurnWithReconnect(turnId: string, options: { attachOnlyFirst: boolean }): Promise<void> {
    // Check if replay during attach already delivered the terminal outcome!
    const alreadyDone = this.turnTerminalOutcomes.get(turnId);
    if (alreadyDone) {
      if (this.activeTurnId === turnId) this.activeTurnId = undefined;
      this.emitEngineMeta({ remoteTurnId: undefined }, true);
      if (alreadyDone.status === 'failed') {
        throw new Error(alreadyDone.error || 'Remote ACP turn failed');
      }
      this.options.onEvent({
        type: 'completed',
        data: { stopReason: alreadyDone.stopReason ?? (alreadyDone.status === 'cancelled' ? 'cancelled' : 'end_turn') }
      });
      return;
    }

    let consecutiveFailures = 0;

    while (true) {
      if (this.detaching) {
        throw new SshSessionDetachedError();
      }
      if (this.stopping) {
        throw new Error('Session stopped');
      }

      // Ensure we are connected to the remote host (or inspect offline snapshot).
      if (!this.bridge) {
        try {
          const result = await this.openBridgeAndAttach({
            attachOnly: true
          });
          consecutiveFailures = 0;

          // Replay during attach may have settled the turn!
          const settledAfterAttach = this.turnTerminalOutcomes.get(turnId);
          if (settledAfterAttach) {
            if (this.activeTurnId === turnId) this.activeTurnId = undefined;
            this.emitEngineMeta({ remoteTurnId: undefined }, true);
            if (settledAfterAttach.status === 'failed') {
              throw new Error(settledAfterAttach.error || 'Remote ACP turn failed');
            }
            this.options.onEvent({
              type: 'completed',
              data: { stopReason: settledAfterAttach.stopReason ?? (settledAfterAttach.status === 'cancelled' ? 'cancelled' : 'end_turn') }
            });
            return;
          }

          if (!result.alive) {
            // Remote daemon is NOT running and journal has no terminal entry for this turn.
            const recorded = result.state?.turns?.[turnId];
            if (recorded && (recorded.status === 'completed' || recorded.status === 'cancelled' || recorded.status === 'failed')) {
              if (this.activeTurnId === turnId) this.activeTurnId = undefined;
              this.emitEngineMeta({ remoteTurnId: undefined, remoteConnectionState: 'detached' });
              if (recorded.status === 'failed') throw new Error(recorded.error || 'Remote ACP turn failed');
              this.options.onEvent({
                type: 'completed',
                data: { stopReason: recorded.stopReason ?? (recorded.status === 'cancelled' ? 'cancelled' : 'end_turn') }
              });
              return;
            }
            if (this.activeTurnId === turnId) this.activeTurnId = undefined;
            this.emitEngineMeta({ remoteTurnId: undefined, remoteConnectionState: 'detached', remoteError: '远端托管进程已退出' });
            throw new SshRemoteHostLostError('远端主机托管进程已退出，未能恢复此轮任务');
          }

          // Daemon is alive; check whether this turn is actually running on it.
          const remoteTurn = result.state?.turns?.[turnId];
          if (remoteTurn && remoteTurn.status !== 'running') {
            if (this.activeTurnId === turnId) this.activeTurnId = undefined;
            this.emitEngineMeta({ remoteTurnId: undefined }, true);
            if (remoteTurn.status === 'failed') throw new Error(remoteTurn.error || 'Remote ACP turn failed');
            this.options.onEvent({
              type: 'completed',
              data: { stopReason: remoteTurn.stopReason ?? (remoteTurn.status === 'cancelled' ? 'cancelled' : 'end_turn') }
            });
            return;
          }
          if (!remoteTurn && result.state?.activeTurnId !== turnId && options.attachOnlyFirst) {
            if (this.activeTurnId === turnId) this.activeTurnId = undefined;
            this.emitEngineMeta({ remoteTurnId: undefined, remoteConnectionState: 'connected' });
            throw new SshRemoteHostLostError('远端主机上未找到该运行中任务，可能已在断连前结束或重启');
          }
        } catch (error) {
          if (error instanceof SshSessionDetachedError || error instanceof SshRemoteHostLostError || this.detaching || this.stopping) {
            throw error;
          }
          if (this.cancelRequested) {
            if (this.activeTurnId === turnId) this.activeTurnId = undefined;
            this.emitEngineMeta({ remoteTurnId: undefined, remoteConnectionState: 'detached' });
            this.options.onEvent({ type: 'completed', data: { stopReason: 'cancelled' } });
            return;
          }
          consecutiveFailures += 1;
          const detail = error instanceof Error ? error.message : String(error);
          const nextState: SshRemoteConnectionState = consecutiveFailures >= this.unreachableAfterAttempts
            ? 'unreachable'
            : 'reconnecting';
          this.emitEngineMeta({ remoteConnectionState: nextState, remoteError: detail });
          const delay = this.reconnectDelaysMs[Math.min(consecutiveFailures - 1, this.reconnectDelaysMs.length - 1)] ?? 5_000;
          await this.sleepInterruptible(delay);
          continue;
        }
      }

      // Bridge is live; wait until either the turn finishes OR the bridge closes OR detach/stop happens.
      const currentBridge = this.bridge!;
      const outcome = await new Promise<'finished' | 'disconnected' | Error>(resolve => {
        // Double-check terminal cache synchronously before registering waiter.
        const cached = this.turnTerminalOutcomes.get(turnId);
        if (cached) {
          this.activeTurnWaiter = {
            turnId,
            resolve: () => resolve('finished'),
            reject: err => resolve(err)
          };
          this.settleActiveTurnIfMatches(turnId, cached);
          return;
        }
        let settled = false;
        const finish = (val: 'finished' | 'disconnected' | Error) => {
          if (settled) return;
          settled = true;
          if (this.activeTurnWaiter?.turnId === turnId) this.activeTurnWaiter = undefined;
          resolve(val);
        };
        this.activeTurnWaiter = {
          turnId,
          resolve: () => finish('finished'),
          reject: err => finish(err)
        };
        void currentBridge.closed.then(() => {
          finish('disconnected');
        });
      });

      if (outcome === 'finished') {
        return;
      }
      if (outcome instanceof Error) {
        throw outcome;
      }
      // outcome === 'disconnected'
      if (this.detaching) {
        throw new SshSessionDetachedError();
      }
      if (this.stopping) {
        throw new Error('Session stopped');
      }
      // Transient SSH drop while remote task is still running -> backoff & reattach!
      consecutiveFailures += 1;
      const delay = this.reconnectDelaysMs[Math.min(consecutiveFailures - 1, this.reconnectDelaysMs.length - 1)] ?? 1_000;
      await this.sleepInterruptible(delay);
    }
  }

  async send(prompt: string, options?: { turnId?: string }): Promise<void> {
    this.detaching = false;
    this.cancelRequested = false;
    if (!this.bridge) await this.start();
    const turnId = options?.turnId || `turn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.activeTurnId = turnId;
    this.emitEngineMeta({ remoteTurnId: turnId, remoteConnectionState: 'connected', remoteError: undefined });

    await this.sendControl('prompt', {
      turnId,
      prompt,
      permissionMode: this.permissionMode,
      ...(this.riskPolicy ? { riskPolicy: this.riskPolicy } : {})
    }, Math.max(this.controlTimeoutMs, 30_000));

    await this.waitForTurnWithReconnect(turnId, { attachOnlyFirst: false });
  }

  /**
   * Reattach to a remote turn that was left running when local AgentDock shut down or restarted.
   * Replays all events with `seq > afterSeq` and waits until the turn finishes (or settles
   * immediately if the turn already completed while local AgentDock was offline).
   */
  async attachTurn(turnId: string, options?: { afterSeq?: number }): Promise<void> {
    this.detaching = false;
    this.stopping = false;
    this.cancelRequested = false;
    if (typeof options?.afterSeq === 'number' && options.afterSeq > this.lastRemoteSeq) {
      this.lastRemoteSeq = Math.floor(options.afterSeq);
      this.lastCheckpointedSeq = this.lastRemoteSeq;
    }
    this.activeTurnId = turnId;
    this.emitEngineMeta({ remoteTurnId: turnId, remoteConnectionState: 'reconnecting' });
    await this.waitForTurnWithReconnect(turnId, { attachOnlyFirst: true });
  }

  /**
   * Gracefully detach from the remote SSH host daemon WITHOUT cancelling the running turn
   * or killing the remote ACP process. Used during local AgentDock shutdown/restart/upgrade.
   */
  async detach(): Promise<void> {
    this.detaching = true;
    const waiter = this.activeTurnWaiter;
    this.activeTurnWaiter = undefined;
    if (waiter) {
      waiter.reject(new SshSessionDetachedError());
    }
    this.wakeReconnect();
    const conn = this.bridge;
    this.bridge = undefined;
    if (conn) {
      await conn.close().catch(() => undefined);
    }
    this.rejectAllPendingAcks(new SshSessionDetachedError());
    this.emitEngineMeta({
      remoteConnectionState: 'detached',
      ...(this.activeTurnId ? { remoteTurnId: this.activeTurnId } : {})
    }, true);
  }

  async interrupt(): Promise<void> {
    this.cancelRequested = true;
    if (this.bridge) {
      await this.sendControl('cancel', { reason: 'AgentDock interrupt' }).catch(() => undefined);
      return;
    }
    // Bridge is currently down/reconnecting: dispatch one-shot cancel via SSH and wake reconnect
    // so we immediately observe the cancelled terminal event (or abort waiting if unreachable).
    await cancelRemoteSshSession({
      sshHost: this.options.sshHost,
      sessionId: this.options.sessionId,
      remoteHostId: this.hostId,
      reason: 'AgentDock interrupt',
      localCwd: this.localCwd,
      transport: this.options.transport
    });
    this.wakeReconnect();
  }

  async resume(): Promise<void> {
    if (this.activeTurnId && !this.bridge) {
      this.reconnectNow();
      return;
    }
    await this.start();
  }

  async stop(options: { discardSession?: boolean } = {}): Promise<void> {
    this.stopping = true;
    const waiter = this.activeTurnWaiter;
    this.activeTurnWaiter = undefined;
    this.activeTurnId = undefined;
    if (waiter) {
      waiter.reject(new Error('AgentDock stop'));
    }
    this.wakeReconnect();

    const conn = this.bridge;
    this.bridge = undefined;
    let terminatedCleanly = false;
    if (conn) {
      try {
        const reqId = `req-${this.nextReqId++}`;
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            this.pendingAcks.delete(reqId);
            reject(new Error('terminate timed out'));
          }, 5_000);
          timer.unref?.();
          this.pendingAcks.set(reqId, {
            resolve: () => { clearTimeout(timer); resolve(); },
            reject: err => { clearTimeout(timer); reject(err); }
          });
          conn.write({
            type: 'terminate',
            reqId,
            discardSession: Boolean(options.discardSession),
            reason: 'AgentDock stop'
          });
        });
        terminatedCleanly = true;
      } catch { /* fallback to one-shot terminate below */ }
      await conn.close().catch(() => undefined);
    }

    if (!terminatedCleanly) {
      await terminateRemoteSshSession({
        sshHost: this.options.sshHost,
        sessionId: this.options.sessionId,
        remoteHostId: this.hostId,
        discardSession: options.discardSession,
        localCwd: this.localCwd,
        transport: this.options.transport
      });
    }

    this.rejectAllPendingAcks(new Error('AgentDock stop'));
    this.cachedConfigOptions = undefined;
    this.steeringSupported = undefined;
    this.emitEngineMeta({
      remoteTurnId: undefined,
      remoteConnectionState: 'detached',
      remoteError: undefined,
      ...(options.discardSession ? { remoteAcpSessionId: undefined } : {})
    }, true);
  }

  async resolvePermission(id: string, approved: boolean): Promise<boolean> {
    if (!this.bridge) return false;
    const res = await this.sendControl('resolve_permission', { id, approved });
    return Boolean(res?.resolved);
  }

  async steerMidTurn(prompt: string): Promise<AcpSteerResult> {
    if (this.steeringSupported === false) {
      return { outcome: 'unsupported', reason: 'Agent did not advertise ACP _session/steering support' };
    }
    if (!this.bridge || !this.activeTurnId) {
      return { outcome: 'idle', reason: 'no_active_turn' };
    }
    const res = await this.sendControl('steer', { prompt });
    const outcome = res?.outcome;
    if (outcome === 'injected') return { outcome: 'injected' };
    if (outcome === 'unsupported') {
      this.steeringSupported = false;
      return { outcome: 'unsupported', ...(res?.reason ? { reason: res.reason } : {}) };
    }
    return { outcome: 'idle', ...(res?.reason ? { reason: res.reason } : {}) };
  }

  async steer(prompt: string): Promise<boolean> {
    const res = await this.steerMidTurn(prompt);
    return res.outcome === 'injected';
  }

  async setModel(model: string): Promise<void> {
    if (!this.bridge) await this.start();
    const res = await this.sendControl('set_model', { model });
    if (Array.isArray(res?.configOptions)) this.cachedConfigOptions = res.configOptions;
    this.agent.model = model;
  }

  async setReasoningEffort(reasoningEffort: string): Promise<void> {
    if (!this.bridge) await this.start();
    const options = this.cachedConfigOptions ?? [];
    const reasoning = options.find(opt => opt?.category === 'thought_level' || opt?.id === 'reasoning_effort' || opt?.id === 'effort');
    if (!reasoning || typeof reasoning.id !== 'string') {
      throw new Error(`Agent ${this.agent.id} does not support runtime reasoning effort switching`);
    }
    const res = await this.sendControl('set_config_option', { key: reasoning.id, value: reasoningEffort });
    if (Array.isArray(res?.configOptions)) this.cachedConfigOptions = res.configOptions;
    this.agent.reasoningEffort = reasoningEffort;
  }

  async setFastMode(enabled: boolean): Promise<void> {
    if (!this.bridge) await this.start();
    const fastOption = findFastModeConfigOption(this.cachedConfigOptions ?? []);
    if (!fastOption || typeof fastOption.id !== 'string') {
      throw new Error(`当前 Agent（${this.agent.id}）不支持 fast 模式`);
    }
    const targetValue = resolveFastModeTargetValue(fastOption, enabled);
    const res = await this.sendControl('set_config_option', { key: fastOption.id, value: targetValue });
    if (Array.isArray(res?.configOptions)) this.cachedConfigOptions = res.configOptions;
    this.agent.fastMode = enabled;
  }

  async getFastModeStatus(): Promise<{ supported: boolean; enabled: boolean; reason?: string }> {
    if (!this.bridge) await this.start();
    const fastOption = findFastModeConfigOption(this.cachedConfigOptions ?? []);
    if (!fastOption || typeof fastOption.id !== 'string') {
      return { supported: false, enabled: false, reason: `当前 Agent（${this.agent.id}）不支持 fast 模式` };
    }
    const current = parseFastModeOptionValue(fastOption);
    return { supported: true, enabled: current ?? Boolean(this.agent.fastMode) };
  }
}
