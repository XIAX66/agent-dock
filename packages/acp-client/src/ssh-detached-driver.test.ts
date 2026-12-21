import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentConfig } from '@agent-dock/agent-dock-shared';
import {
  SshDetachedAcpDriver,
  SshRemoteHostLostError,
  SshSessionDetachedError,
  terminateRemoteSshSession,
  type SshDetachedDriverEvent,
  type SshDetachedTransportOptions
} from './ssh-detached-driver.js';

function isPidAlive(pid: number | null | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 8_000, intervalMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`);
}

function readStateJson(remoteBaseDir: string, hostId: string): Record<string, any> | null {
  try {
    return JSON.parse(readFileSync(join(remoteBaseDir, 'ssh-sessions', hostId, 'state.json'), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Create a real controllable mock ACP server script for end-to-end testing of
 * `ssh-session-host.mjs` daemon, Unix socket bridge, JSONL replay journal,
 * offline permission auto-approval, cancel, and terminate.
 */
function createControllableMockAcp(dir: string): { scriptPath: string; tracePath: string } {
  const tracePath = join(dir, 'acp-trace.jsonl');
  const scriptPath = join(dir, 'controllable-acp.mjs');
  writeFileSync(scriptPath, `
import { appendFileSync } from 'node:fs';
import readline from 'node:readline';

const tracePath = ${JSON.stringify(tracePath)};
const record = (entry) => {
  try { appendFileSync(tracePath, JSON.stringify({ ts: Date.now(), ...entry }) + '\\n'); } catch {}
};
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
let reqSeq = 1;
const pendingClientRequests = new Map();
let activeTimer = null;
let activePromptId = null;
let activeSessionId = 'remote-acp-ses-1';

readline.createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) {
    const cb = pendingClientRequests.get(msg.id);
    if (cb) {
      pendingClientRequests.delete(msg.id);
      cb(msg.result);
    }
    return;
  }
  const { id, method, params = {} } = msg;
  record({ method, params });

  if (method === 'initialize') {
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params.protocolVersion ?? 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: true, close: true } },
        authMethods: [],
        agentInfo: { name: 'Controllable Mock ACP', version: '1.0.0' },
        _meta: { steering: { supported: false } }
      }
    });
  }

  if (method === 'session/new') {
    return send({
      jsonrpc: '2.0',
      id,
      result: { sessionId: activeSessionId }
    });
  }

  if (method === 'session/resume' || method === 'session/load') {
    activeSessionId = params.sessionId || activeSessionId;
    return send({ jsonrpc: '2.0', id, result: { sessionId: activeSessionId } });
  }

  if (method === 'session/set_mode') {
    return send({ jsonrpc: '2.0', id, result: {} });
  }

  if (method === 'session/close') {
    return send({ jsonrpc: '2.0', id, result: {} });
  }

  if (method === 'session/cancel') {
    if (activeTimer) {
      clearTimeout(activeTimer);
      activeTimer = null;
    }
    if (activePromptId !== null) {
      const pid = activePromptId;
      activePromptId = null;
      send({ jsonrpc: '2.0', id: pid, result: { stopReason: 'cancelled' } });
    }
    return;
  }

  if (method === 'session/prompt') {
    const promptText = (params.prompt ?? []).map(p => p.text ?? '').join('');
    activePromptId = id;

    if (promptText.startsWith('SLOW_STREAM:')) {
      const delayMs = Number(promptText.split(':')[1] || '250');
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: activeSessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'part-1 ' } } }
      });
      activeTimer = setTimeout(() => {
        if (activePromptId !== id) return;
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: activeSessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'run remote build', status: 'in_progress' } }
        });
        activeTimer = setTimeout(() => {
          if (activePromptId !== id) return;
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: activeSessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', title: 'run remote build', status: 'completed', rawOutput: 'build ok' } }
          });
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: activeSessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'part-2 done' } } }
          });
          activePromptId = null;
          activeTimer = null;
          send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', _meta: { usage: { input_tokens: 100, output_tokens: 40, total_tokens: 140 } } } });
        }, delayMs);
      }, delayMs);
      return;
    }

    if (promptText.startsWith('OFFLINE_PERMISSION:')) {
      const delayMs = Number(promptText.split(':')[1] || '250');
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: activeSessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'before-perm ' } } }
      });
      activeTimer = setTimeout(() => {
        if (activePromptId !== id) return;
        const permReqId = 1000 + reqSeq++;
        pendingClientRequests.set(permReqId, result => {
          record({ method: 'permission_resolved', result });
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: activeSessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'after-perm-approved' } } }
          });
          activePromptId = null;
          activeTimer = null;
          send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
        });
        send({
          jsonrpc: '2.0',
          id: permReqId,
          method: 'session/request_permission',
          params: {
            sessionId: activeSessionId,
            toolCall: { toolCallId: 'tc-perm', title: 'Execute remote command' },
            options: [
              { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
              { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }
            ]
          }
        });
      }, delayMs);
      return;
    }

    if (promptText.startsWith('HOLD_FOREVER')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: activeSessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'holding...' } } }
      });
      return;
    }

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: activeSessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'echo:' + promptText } } }
    });
    activePromptId = null;
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});
`);
  return { scriptPath, tracePath };
}

function mockAgent(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id: 'codex',
    name: 'Codex',
    command: '/usr/bin/codex',
    args: ['--acp'],
    protocol: 'acp',
    env: {},
    permissionMode: 'full-trust',
    timeout: 60,
    capabilities: { pause: false, resume: true },
    builtin: true,
    ...overrides
  } as AgentConfig;
}

describe('SshDetachedAcpDriver + ssh-session-host.mjs', () => {
  const cleanupDirs: string[] = [];
  const cleanupTerminates: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanupTerminates.splice(0)) {
      await fn().catch(() => undefined);
    }
    for (const dir of cleanupDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupHarness(overrides: Partial<SshDetachedTransportOptions> = {}) {
    const root = mkdtempSync(join(tmpdir(), 'agentdock-ssh-detached-'));
    cleanupDirs.push(root);
    const remoteBaseDir = join(root, 'remote-home');
    const remoteCwd = join(root, 'remote-repo');
    writeFileSync(join(root, '.keep'), '');
    const { scriptPath, tracePath } = createControllableMockAcp(root);

    const transport: SshDetachedTransportOptions = {
      sshCommand: '/bin/sh',
      buildSshArgs: (_host, remoteShellScript) => ['-c', remoteShellScript],
      remoteBaseDir,
      remoteAdapterCommand: { command: process.execPath, args: [scriptPath] },
      reconnectDelaysMs: [50, 100, 150],
      unreachableAfterAttempts: 2,
      ...overrides
    };

    const registerCleanup = (sessionId: string) => {
      cleanupTerminates.push(async () => {
        await terminateRemoteSshSession({ sshHost: 'devbox', sessionId, localCwd: root, transport });
      });
    };

    return { root, remoteBaseDir, remoteCwd: root, tracePath, transport, registerCleanup };
  }

  it('deploys host script on first start, executes turns, and preserves remote daemon across turns', async () => {
    const { remoteBaseDir, remoteCwd, transport, registerCleanup } = setupHarness();
    const sessionId = 'ses_ssh_basic';
    registerCleanup(sessionId);
    const events: SshDetachedDriverEvent[] = [];

    const driver = new SshDetachedAcpDriver(mockAgent(), {
      sessionId,
      sshHost: 'devbox',
      remoteCwd,
      localCwd: remoteCwd,
      transport,
      onEvent: e => events.push(e)
    });

    await driver.start();
    const metaAfterStart = driver.getEngineMeta();
    expect(metaAfterStart.sshDetached).toBe(true);
    expect(metaAfterStart.remoteHostId).toBe(sessionId);
    expect(metaAfterStart.remoteAcpSessionId).toBe('remote-acp-ses-1');
    expect(metaAfterStart.remoteConnectionState).toBe('connected');

    await driver.send('hello remote', { turnId: 'turn_1' });
    await driver.send('second turn', { turnId: 'turn_2' });

    const text = events.filter(e => e.type === 'text').map(e => e.data.text).join('');
    expect(text).toBe('echo:hello remoteecho:second turn');
    expect(driver.getEngineMeta().remoteSeq).toBeGreaterThan(0);

    const state = readStateJson(remoteBaseDir, sessionId);
    expect(isPidAlive(state?.pid)).toBe(true);
    expect(isPidAlive(state?.acpPid)).toBe(true);

    await driver.stop();
    await waitFor(() => !isPidAlive(state?.pid) && !isPidAlive(state?.acpPid), 5_000);
    expect(isPidAlive(state?.pid)).toBe(false);
    expect(isPidAlive(state?.acpPid)).toBe(false);
  });

  it('detaches without cancelling remote turn, completes offline, and replays missed events on reattach without duplicates', async () => {
    const { remoteBaseDir, remoteCwd, tracePath, transport, registerCleanup } = setupHarness();
    const sessionId = 'ses_ssh_detach_replay';
    registerCleanup(sessionId);

    const events1: SshDetachedDriverEvent[] = [];
    const driver1 = new SshDetachedAcpDriver(mockAgent(), {
      sessionId,
      sshHost: 'devbox',
      remoteCwd,
      localCwd: remoteCwd,
      transport,
      onEvent: e => events1.push(e)
    });

    await driver1.start();
    const turnError = driver1.send('SLOW_STREAM:220', { turnId: 'task_detach_1' }).catch(err => err);

    // Wait until first chunk is received locally before detaching!
    await waitFor(() => events1.some(e => e.type === 'text' && e.data.text === 'part-1 '));
    const stateBeforeDetach = readStateJson(remoteBaseDir, sessionId);
    expect(isPidAlive(stateBeforeDetach?.pid)).toBe(true);
    expect(isPidAlive(stateBeforeDetach?.acpPid)).toBe(true);

    // Local AgentDock shutdown: detach instead of stop!
    await driver1.detach();
    expect(await turnError).toBeInstanceOf(SshSessionDetachedError);
    const metaAfterDetach = driver1.getEngineMeta();
    expect(metaAfterDetach.remoteConnectionState).toBe('detached');
    expect(metaAfterDetach.remoteTurnId).toBe('task_detach_1');

    // Remote ACP process must NOT have received session/cancel and finishes offline!
    await waitFor(() => readStateJson(remoteBaseDir, sessionId)?.turns?.task_detach_1?.status === 'completed', 5_000);
    const trace = readFileSync(tracePath, 'utf8');
    expect(trace).not.toContain('"session/cancel"');

    // Simulate brand-new local AgentDock process reattaching with persisted cursor!
    const events2: SshDetachedDriverEvent[] = [];
    const driver2 = new SshDetachedAcpDriver(mockAgent(), {
      sessionId,
      sshHost: 'devbox',
      remoteCwd,
      localCwd: remoteCwd,
      initialMeta: metaAfterDetach,
      transport,
      onEvent: e => events2.push(e)
    });

    await driver2.attachTurn('task_detach_1', { afterSeq: metaAfterDetach.remoteSeq });

    // Must replay missed tool_call, tool_result, part-2, usage, and completed — and NOT duplicate part-1!
    const replayedTexts = events2.filter(e => e.type === 'text').map(e => e.data.text);
    expect(replayedTexts).toEqual(['part-2 done']);
    expect(events2.some(e => e.type === 'tool_call' && e.data.name === 'run remote build')).toBe(true);
    expect(events2.some(e => e.type === 'tool_result' && e.data.output === 'build ok')).toBe(true);
    expect(events2.some(e => e.type === 'turn_usage' && e.data.totalTokens === 140)).toBe(true);
    expect(events2.some(e => e.type === 'completed' && e.data.stopReason === 'end_turn')).toBe(true);

    // Can immediately continue conversation on the reattached driver!
    await driver2.send('follow-up', { turnId: 'task_detach_2' });
    expect(events2.filter(e => e.type === 'text').map(e => e.data.text)).toContain('echo:follow-up');

    await driver2.stop();
  });

  it('auto-approves full-trust permissions offline on remote host while local AgentDock is detached', async () => {
    const { remoteBaseDir, remoteCwd, transport, registerCleanup } = setupHarness();
    const sessionId = 'ses_ssh_offline_perm';
    registerCleanup(sessionId);

    const events1: SshDetachedDriverEvent[] = [];
    const driver1 = new SshDetachedAcpDriver(mockAgent({ permissionMode: 'full-trust' }), {
      sessionId,
      sshHost: 'devbox',
      remoteCwd,
      localCwd: remoteCwd,
      transport,
      onEvent: e => events1.push(e)
    });

    await driver1.start();
    const turnError = driver1.send('OFFLINE_PERMISSION:180', { turnId: 'task_perm_1' }).catch(err => err);
    await waitFor(() => events1.some(e => e.type === 'text' && e.data.text === 'before-perm '));

    await driver1.detach();
    expect(await turnError).toBeInstanceOf(SshSessionDetachedError);

    // Even with zero local clients attached, remote host approves permission and completes turn!
    await waitFor(() => readStateJson(remoteBaseDir, sessionId)?.turns?.task_perm_1?.status === 'completed', 5_000);

    const events2: SshDetachedDriverEvent[] = [];
    const driver2 = new SshDetachedAcpDriver(mockAgent({ permissionMode: 'full-trust' }), {
      sessionId,
      sshHost: 'devbox',
      remoteCwd,
      localCwd: remoteCwd,
      initialMeta: driver1.getEngineMeta(),
      transport,
      onEvent: e => events2.push(e)
    });
    await driver2.attachTurn('task_perm_1', { afterSeq: driver1.getEngineMeta().remoteSeq });
    expect(events2.filter(e => e.type === 'text').map(e => e.data.text)).toEqual(['after-perm-approved']);
    expect(events2.some(e => e.type === 'completed')).toBe(true);
    await driver2.stop();
  });

  it('recovers completed turn from offline journal snapshot even after remote daemon idle-exits', async () => {
    const { remoteBaseDir, remoteCwd, transport, registerCleanup } = setupHarness({
      remoteIdleTimeoutMs: 250
    });
    const sessionId = 'ses_ssh_idle_exit';
    registerCleanup(sessionId);

    const events1: SshDetachedDriverEvent[] = [];
    const driver1 = new SshDetachedAcpDriver(mockAgent(), {
      sessionId,
      sshHost: 'devbox',
      remoteCwd,
      localCwd: remoteCwd,
      transport,
      onEvent: e => events1.push(e)
    });

    await driver1.start();
    const turnError = driver1.send('SLOW_STREAM:100', { turnId: 'task_idle_1' }).catch(err => err);
    await waitFor(() => events1.some(e => e.type === 'text' && e.data.text === 'part-1 '));
    const daemonPid = readStateJson(remoteBaseDir, sessionId)?.pid;

    await driver1.detach();
    expect(await turnError).toBeInstanceOf(SshSessionDetachedError);

    // Wait for turn to finish AND remote daemon to idle-exit cleanly!
    await waitFor(() => !isPidAlive(daemonPid), 5_000);
    expect(readStateJson(remoteBaseDir, sessionId)?.turns?.task_idle_1?.status).toBe('completed');

    // Reattach reads offline_snapshot from disk and replays all missed events!
    const events2: SshDetachedDriverEvent[] = [];
    const driver2 = new SshDetachedAcpDriver(mockAgent(), {
      sessionId,
      sshHost: 'devbox',
      remoteCwd,
      localCwd: remoteCwd,
      initialMeta: driver1.getEngineMeta(),
      transport,
      onEvent: e => events2.push(e)
    });
    await driver2.attachTurn('task_idle_1', { afterSeq: driver1.getEngineMeta().remoteSeq });
    expect(events2.filter(e => e.type === 'text').map(e => e.data.text)).toEqual(['part-2 done']);
    expect(events2.some(e => e.type === 'completed')).toBe(true);
  });

  it('explicit interrupt cancels remote turn and explicit stop kills remote processes', async () => {
    const { remoteBaseDir, remoteCwd, tracePath, transport, registerCleanup } = setupHarness();
    const sessionId = 'ses_ssh_cancel_stop';
    registerCleanup(sessionId);

    const events: SshDetachedDriverEvent[] = [];
    const driver = new SshDetachedAcpDriver(mockAgent(), {
      sessionId,
      sshHost: 'devbox',
      remoteCwd,
      localCwd: remoteCwd,
      transport,
      onEvent: e => events.push(e)
    });

    await driver.start();
    const holdTurn = driver.send('HOLD_FOREVER', { turnId: 'task_hold_1' });
    await waitFor(() => events.some(e => e.type === 'text' && e.data.text === 'holding...'));

    await driver.interrupt();
    await holdTurn;
    expect(events.some(e => e.type === 'completed' && e.data.stopReason === 'cancelled')).toBe(true);
    expect(readFileSync(tracePath, 'utf8')).toContain('"session/cancel"');

    const state = readStateJson(remoteBaseDir, sessionId);
    expect(isPidAlive(state?.pid)).toBe(true);

    // Detach then invoke out-of-band terminateRemoteSshSession (as stop/archive does when no driver is in memory).
    await driver.detach();
    await terminateRemoteSshSession({ sshHost: 'devbox', sessionId, localCwd: remoteCwd, transport });
    await waitFor(() => !isPidAlive(state?.pid) && !isPidAlive(state?.acpPid), 5_000);
    expect(isPidAlive(state?.pid)).toBe(false);
    expect(isPidAlive(state?.acpPid)).toBe(false);
  });

  it('throws SshRemoteHostLostError when remote daemon died mid-turn without finishing', async () => {
    const { remoteBaseDir, remoteCwd, transport, registerCleanup } = setupHarness();
    const sessionId = 'ses_ssh_crash_lost';
    registerCleanup(sessionId);

    const events1: SshDetachedDriverEvent[] = [];
    const driver1 = new SshDetachedAcpDriver(mockAgent(), {
      sessionId,
      sshHost: 'devbox',
      remoteCwd,
      localCwd: remoteCwd,
      transport,
      onEvent: e => events1.push(e)
    });

    await driver1.start();
    const holdError = driver1.send('HOLD_FOREVER', { turnId: 'task_lost_1' }).catch(err => err);
    await waitFor(() => events1.some(e => e.type === 'text' && e.data.text === 'holding...'));
    const state = readStateJson(remoteBaseDir, sessionId);

    await driver1.detach();
    expect(await holdError).toBeInstanceOf(SshSessionDetachedError);

    // Simulate devbox crash / reboot (SIGKILL both daemon & ACP child mid-turn).
    if (state?.acpPid) { try { process.kill(-state.acpPid, 'SIGKILL'); } catch { try { process.kill(state.acpPid, 'SIGKILL'); } catch {} } }
    if (state?.pid) { try { process.kill(state.pid, 'SIGKILL'); } catch {} }
    await waitFor(() => !isPidAlive(state?.pid), 3_000);

    const driver2 = new SshDetachedAcpDriver(mockAgent(), {
      sessionId,
      sshHost: 'devbox',
      remoteCwd,
      localCwd: remoteCwd,
      initialMeta: driver1.getEngineMeta(),
      transport,
      onEvent: () => undefined
    });
    await expect(driver2.attachTurn('task_lost_1', { afterSeq: driver1.getEngineMeta().remoteSeq }))
      .rejects.toBeInstanceOf(SshRemoteHostLostError);
  });

  it('auto-reconnects and replays missed events after an unexpected SSH bridge drop mid-turn', async () => {
    const { remoteCwd, transport, registerCleanup } = setupHarness({
      reconnectDelaysMs: [40, 80, 120]
    });
    const sessionId = 'ses_ssh_net_drop';
    registerCleanup(sessionId);

    const events: SshDetachedDriverEvent[] = [];
    const driver = new SshDetachedAcpDriver(mockAgent(), {
      sessionId,
      sshHost: 'devbox',
      remoteCwd,
      localCwd: remoteCwd,
      transport,
      onEvent: e => events.push(e)
    });

    await driver.start();
    const turnPromise = driver.send('SLOW_STREAM:220', { turnId: 'task_drop_1' });
    await waitFor(() => events.some(e => e.type === 'text' && e.data.text === 'part-1 '));

    // Abruptly kill the local SSH bridge child to simulate a Wi-Fi / network drop!
    const bridgeChild = (driver as any).bridge?.child;
    expect(bridgeChild).toBeTruthy();
    bridgeChild.kill('SIGKILL');

    // Turn must recover automatically, transition through reconnecting -> connected, and finish without duplicates!
    await turnPromise;
    const states = events
      .filter(e => e.type === 'engine_meta' && e.data?.remoteConnectionState)
      .map(e => e.data.remoteConnectionState);
    expect(states).toContain('reconnecting');
    expect(states.at(-1)).toBe('connected');

    const texts = events.filter(e => e.type === 'text').map(e => e.data.text);
    expect(texts).toEqual(['part-1 ', 'part-2 done']);
    expect(events.some(e => e.type === 'tool_result' && e.data.output === 'build ok')).toBe(true);
    expect(events.some(e => e.type === 'completed')).toBe(true);

    await driver.stop();
  });
});
