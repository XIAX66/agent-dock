import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentConfig } from '@agent-dock/agent-dock-shared';
import { terminateRemoteSshSession, type SshDetachedTransportOptions } from '@agent-dock/agent-dock-acp-client';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import { AgentDockRuntime, type AgentDriver } from './index.js';

function isPidAlive(pid: number | null | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 10_000, intervalMs = 30): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`);
}

function createSlowRemoteMockAcp(dir: string): { scriptPath: string; tracePath: string } {
  const tracePath = join(dir, 'runtime-acp-trace.jsonl');
  const scriptPath = join(dir, 'runtime-slow-acp.mjs');
  writeFileSync(scriptPath, `
import { appendFileSync } from 'node:fs';
import readline from 'node:readline';

const tracePath = ${JSON.stringify(tracePath)};
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
let activeTimer = null;
let activePromptId = null;
let sessionId = 'remote-rt-acp-1';

readline.createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { id, method, params = {} } = msg;
  if (method) {
    try { appendFileSync(tracePath, JSON.stringify({ ts: Date.now(), method }) + '\\n'); } catch {}
  }

  if (method === 'initialize') {
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params.protocolVersion ?? 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: true, close: true } },
        authMethods: [],
        agentInfo: { name: 'Runtime Slow Mock ACP', version: '1.0.0' }
      }
    });
  }
  if (method === 'session/new') return send({ jsonrpc: '2.0', id, result: { sessionId } });
  if (method === 'session/resume' || method === 'session/load') {
    sessionId = params.sessionId || sessionId;
    return send({ jsonrpc: '2.0', id, result: { sessionId } });
  }
  if (method === 'session/set_mode' || method === 'session/close') return send({ jsonrpc: '2.0', id, result: {} });
  if (method === 'session/cancel') {
    if (activeTimer) { clearTimeout(activeTimer); activeTimer = null; }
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
    if (promptText.startsWith('LONG_JOB:')) {
      const delayMs = Number(promptText.split(':')[1] || '250');
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'step-1 ' } } } });
      activeTimer = setTimeout(() => {
        if (activePromptId !== id) return;
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'tool-build', title: 'remote compile', status: 'in_progress' } } });
        activeTimer = setTimeout(() => {
          if (activePromptId !== id) return;
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-build', title: 'remote compile', status: 'completed', rawOutput: 'compiled 0 errors' } } });
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'step-2 finished' } } } });
          activePromptId = null;
          activeTimer = null;
          send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
        }, delayMs);
      }, delayMs);
      return;
    }
    if (promptText.startsWith('BLOCK_FOREVER')) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'blocking...' } } } });
      return;
    }
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply:' + promptText } } } });
    activePromptId = null;
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});
`);
  return { scriptPath, tracePath };
}

function remoteCodexAgent(cwd: string): AgentConfig {
  return {
    id: 'codex',
    name: 'Codex',
    command: '/usr/bin/codex',
    args: ['--acp'],
    protocol: 'acp',
    cwd,
    env: {},
    permissionMode: 'full-trust',
    timeout: 60,
    capabilities: { pause: false, resume: true },
    builtin: true
  } as AgentConfig;
}

describe('AgentDockRuntime SSH detached keepalive, restart replay & explicit stop', () => {
  const dirs: string[] = [];
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0)) {
      await fn().catch(() => undefined);
    }
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('detaches SSH session on local shutdown without cancelling, then reattaches and replays missed output on restart', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentdock-rt-ssh-'));
    dirs.push(root);
    const dbPath = join(root, 'agentdock.db');
    const remoteBaseDir = join(root, 'remote-home');
    const { scriptPath, tracePath } = createSlowRemoteMockAcp(root);

    const sshDetachedTransport: SshDetachedTransportOptions = {
      sshCommand: '/bin/sh',
      buildSshArgs: (_host, remoteShellScript) => ['-c', remoteShellScript],
      remoteBaseDir,
      remoteAdapterCommand: { command: process.execPath, args: [scriptPath] },
      reconnectDelaysMs: [40, 80, 120]
    };

    const agent = remoteCodexAgent(root);
    const repos1 = createRepositories(dbPath);
    const runtime1 = new AgentDockRuntime(repos1, {
      sshDetachedTransport,
      streamCoalesce: { maxBytes: 1, maxDelayMs: 0 }
    });
    cleanups.push(async () => { await runtime1.shutdown().catch(() => undefined); repos1.close(); });

    await runtime1.initialize([agent]);
    const session = await runtime1.start({ agentId: 'codex', cwd: root, sshHost: 'devbox' });
    cleanups.push(async () => {
      await terminateRemoteSshSession({ sshHost: 'devbox', sessionId: session.id, localCwd: root, transport: sshDetachedTransport });
    });

    expect(session.engineCapabilities?.detachedKeepalive).toBe(true);
    expect(session.engineMeta?.sshDetached).toBe(true);

    // Dispatch a long-running remote task + a follow-up queued task!
    const dispatched = await runtime1.dispatch(session.id, 'LONG_JOB:250', 'queue');
    const queuedFollowUp = await runtime1.dispatch(session.id, 'next after restart', 'queue');
    expect(queuedFollowUp.status).toBe('queued');

    // Wait until step-1 has landed in SQLite.
    await waitFor(async () => {
      const evts = await repos1.events.list(session.id);
      return evts.some(e => e.type === 'text' && (e.data as any)?.text?.includes('step-1'));
    });

    // Simulate local AgentDock shutdown/restart (SIGINT / SIGTERM / upgrade)!
    await runtime1.shutdown();
    repos1.close();

    // Immediately inspect SQLite while local AgentDock is down:
    // Task MUST remain `running` (NOT interrupted!), session stays active, engineMeta = detached!
    const reposCheck = createRepositories(dbPath);
    const sessionWhileDown = await reposCheck.sessions.get(session.id);
    const tasksWhileDown = await reposCheck.tasks.listBySession(session.id);
    const task1WhileDown = tasksWhileDown.find(t => t.id === dispatched.id);
    reposCheck.close();

    expect(task1WhileDown?.status).toBe('running');
    expect(sessionWhileDown?.state).not.toBe('interrupted');
    expect(sessionWhileDown?.engineMeta?.sshDetached).toBe(true);
    expect(sessionWhileDown?.engineMeta?.remoteConnectionState).toBe('detached');
    expect(sessionWhileDown?.engineMeta?.remoteTurnId).toBe(dispatched.id);

    // Wait while local is completely shut down so remote finishes offline!
    const remoteStatePath = join(remoteBaseDir, 'ssh-sessions', session.id, 'state.json');
    await waitFor(() => {
      try {
        const s = JSON.parse(readFileSync(remoteStatePath, 'utf8'));
        return s?.turns?.[dispatched.id]?.status === 'completed';
      } catch { return false; }
    }, 6_000);

    // Remote ACP must NEVER have received session/cancel!
    expect(readFileSync(tracePath, 'utf8')).not.toContain('"session/cancel"');

    // Restart local AgentDock in a fresh runtime instance against the same SQLite DB!
    const repos2 = createRepositories(dbPath);
    const runtime2 = new AgentDockRuntime(repos2, {
      sshDetachedTransport,
      streamCoalesce: { maxBytes: 1, maxDelayMs: 0 }
    });
    cleanups.push(async () => { await runtime2.shutdown().catch(() => undefined); repos2.close(); });

    await runtime2.initialize([agent]);

    // Must NOT be falsely classified as a daemon_restart interruption!
    expect(runtime2.getStartupInterruptedTasks()).toEqual([]);

    // Wait for Turn 1 reattach + replay AND queued Turn 2 to finish automatically!
    await waitFor(async () => {
      const tasks = await repos2.tasks.listBySession(session.id);
      const t1 = tasks.find(t => t.id === dispatched.id);
      const t2 = tasks.find(t => t.id === queuedFollowUp.id);
      return t1?.status === 'completed' && t2?.status === 'completed';
    }, 8_000);

    const finalTasks = await repos2.tasks.listBySession(session.id);
    const t1Final = finalTasks.find(t => t.id === dispatched.id)!;
    const t2Final = finalTasks.find(t => t.id === queuedFollowUp.id)!;
    expect(t1Final.status).toBe('completed');
    expect(t1Final.finalText).toContain('step-2 finished');
    expect(t2Final.status).toBe('completed');
    expect(t2Final.finalText).toBe('reply:next after restart');

    // Check events in SQLite: missed tool_call, tool_result, step-2 all replayed, step-1 NOT duplicated!
    const allEvents = await repos2.events.list(session.id);
    const step1Count = allEvents.filter(e => e.type === 'text' && (e.data as any)?.role !== 'user' && String((e.data as any)?.text ?? '').includes('step-1')).length;
    expect(step1Count).toBe(1);
    expect(allEvents.some(e => e.type === 'tool_call' && (e.data as any)?.name === 'remote compile')).toBe(true);
    expect(allEvents.some(e => e.type === 'tool_result' && (e.data as any)?.output === 'compiled 0 errors')).toBe(true);

    const finalSession = await runtime2.getSession(session.id);
    expect(finalSession?.state).toBe('completed');
    expect(finalSession?.engineMeta?.remoteTurnId).toBeUndefined();

    // Explicitly stopping/archiving the session cleans up the remote daemon & ACP child!
    const remoteState = JSON.parse(readFileSync(remoteStatePath, 'utf8'));
    await runtime2.archive(session.id);
    await waitFor(() => !isPidAlive(remoteState?.pid) && !isPidAlive(remoteState?.acpPid), 5_000);
    expect(isPidAlive(remoteState?.pid)).toBe(false);
    expect(isPidAlive(remoteState?.acpPid)).toBe(false);
  });

  it('explicitly cancels remote turn on interrupt() and kills remote host on stop() even when detached', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentdock-rt-ssh-stop-'));
    dirs.push(root);
    const dbPath = join(root, 'agentdock.db');
    const remoteBaseDir = join(root, 'remote-home');
    const { scriptPath, tracePath } = createSlowRemoteMockAcp(root);

    const sshDetachedTransport: SshDetachedTransportOptions = {
      sshCommand: '/bin/sh',
      buildSshArgs: (_host, remoteShellScript) => ['-c', remoteShellScript],
      remoteBaseDir,
      remoteAdapterCommand: { command: process.execPath, args: [scriptPath] },
      reconnectDelaysMs: [40, 80]
    };

    const agent = remoteCodexAgent(root);
    const repos = createRepositories(dbPath);
    const runtime = new AgentDockRuntime(repos, {
      sshDetachedTransport,
      streamCoalesce: { maxBytes: 1, maxDelayMs: 0 }
    });
    cleanups.push(async () => { await runtime.shutdown().catch(() => undefined); repos.close(); });

    await runtime.initialize([agent]);
    const session = await runtime.start({ agentId: 'codex', cwd: root, sshHost: 'devbox' });
    cleanups.push(async () => {
      await terminateRemoteSshSession({ sshHost: 'devbox', sessionId: session.id, localCwd: root, transport: sshDetachedTransport });
    });

    const task = await runtime.dispatch(session.id, 'BLOCK_FOREVER', 'queue');
    await waitFor(async () => {
      const evts = await repos.events.list(session.id);
      return evts.some(e => e.type === 'text' && (e.data as any)?.text === 'blocking...');
    });

    // User clicks Interrupt -> remote ACP receives session/cancel and task becomes interrupted(user)!
    await runtime.interrupt(session.id);
    await waitFor(async () => {
      const tasks = await repos.tasks.listBySession(session.id);
      return tasks.find(t => t.id === task.id)?.status === 'interrupted';
    });
    const afterInterrupt = await runtime.getSession(session.id);
    expect(afterInterrupt?.state).toBe('interrupted');
    expect(afterInterrupt?.interruptIntent).toBe('user');
    expect(readFileSync(tracePath, 'utf8')).toContain('"session/cancel"');

    // User clicks Stop -> remote daemon and ACP child are both terminated cleanly!
    const remoteStatePath = join(remoteBaseDir, 'ssh-sessions', session.id, 'state.json');
    const remoteState = JSON.parse(readFileSync(remoteStatePath, 'utf8'));
    expect(isPidAlive(remoteState?.pid)).toBe(true);

    await runtime.stop(session.id);
    await waitFor(() => !isPidAlive(remoteState?.pid) && !isPidAlive(remoteState?.acpPid), 5_000);
    expect(isPidAlive(remoteState?.pid)).toBe(false);
    expect(isPidAlive(remoteState?.acpPid)).toBe(false);
    expect((await runtime.getSession(session.id))?.state).toBe('stopped');
  });

  it('preserves existing shutdown/restart interruption behavior for ordinary local sessions without regression', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentdock-rt-local-reg-'));
    dirs.push(root);
    const dbPath = join(root, 'agentdock.db');

    let stopCalled = 0;
    let rejectSend: ((err: Error) => void) | undefined;
    const localAgent: AgentConfig = {
      id: 'local-mock',
      name: 'Local Mock',
      command: '/usr/bin/mock',
      args: [],
      protocol: 'acp',
      cwd: root,
      env: {},
      permissionMode: 'full-trust',
      timeout: 60,
      capabilities: { pause: false, resume: true },
      builtin: true
    } as AgentConfig;

    const repos1 = createRepositories(dbPath);
    const runtime1 = new AgentDockRuntime(repos1, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_agent, _protocol, onEvent): AgentDriver => ({
        async start() {},
        async send() {
          onEvent({ type: 'text', data: { text: 'local partial' } });
          await new Promise<void>((_resolve, reject) => { rejectSend = reject; });
        },
        async interrupt() { rejectSend?.(new Error('interrupted')); },
        async resume() {},
        async stop() {
          stopCalled += 1;
          rejectSend?.(new Error('AgentDock stop'));
        }
      })
    });
    cleanups.push(async () => { await runtime1.shutdown().catch(() => undefined); repos1.close(); });

    await runtime1.initialize([localAgent]);
    const localSession = await runtime1.start({ agentId: 'local-mock', cwd: root });
    const localTask = await runtime1.dispatch(localSession.id, 'local work', 'queue');
    await waitFor(async () => (await repos1.tasks.listBySession(localSession.id)).some(t => t.id === localTask.id && t.status === 'running'));

    // Shutting down local runtime MUST call driver.stop() and mark local task interrupted!
    await runtime1.shutdown();
    repos1.close();
    expect(stopCalled).toBe(1);

    const repos2 = createRepositories(dbPath);
    const runtime2 = new AgentDockRuntime(repos2, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true })
    });
    cleanups.push(async () => { await runtime2.shutdown().catch(() => undefined); repos2.close(); });
    await runtime2.initialize([localAgent]);

    const afterRestart = await runtime2.getSession(localSession.id);
    expect(afterRestart?.state).toBe('interrupted');
    expect(afterRestart?.interruptIntent).toBe('daemon_restart');
    const tasksAfter = await repos2.tasks.listBySession(localSession.id);
    expect(tasksAfter.find(t => t.id === localTask.id)?.status).toBe('interrupted');
  });

  it('reattaches live while remote task is still running after restart, and handles remote crash gracefully', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentdock-rt-ssh-live-'));
    dirs.push(root);
    const dbPath = join(root, 'agentdock.db');
    const remoteBaseDir = join(root, 'remote-home');
    const { scriptPath } = createSlowRemoteMockAcp(root);

    const sshDetachedTransport: SshDetachedTransportOptions = {
      sshCommand: '/bin/sh',
      buildSshArgs: (_host, remoteShellScript) => ['-c', remoteShellScript],
      remoteBaseDir,
      remoteAdapterCommand: { command: process.execPath, args: [scriptPath] },
      reconnectDelaysMs: [30, 60]
    };

    const agent = remoteCodexAgent(root);
    const repos1 = createRepositories(dbPath);
    const runtime1 = new AgentDockRuntime(repos1, {
      sshDetachedTransport,
      streamCoalesce: { maxBytes: 1, maxDelayMs: 0 }
    });
    cleanups.push(async () => { await runtime1.shutdown().catch(() => undefined); repos1.close(); });

    await runtime1.initialize([agent]);
    const session = await runtime1.start({ agentId: 'codex', cwd: root, sshHost: 'devbox' });
    cleanups.push(async () => {
      await terminateRemoteSshSession({ sshHost: 'devbox', sessionId: session.id, localCwd: root, transport: sshDetachedTransport });
    });

    // Long enough (600ms per stage) that local restart happens WHILE remote task is still actively running!
    const task = await runtime1.dispatch(session.id, 'LONG_JOB:600', 'queue');
    await waitFor(async () => {
      const evts = await repos1.events.list(session.id);
      return evts.some(e => e.type === 'text' && (e.data as any)?.text?.includes('step-1'));
    });

    await runtime1.shutdown();
    repos1.close();

    // Immediately restart while remote task is still running!
    const repos2 = createRepositories(dbPath);
    const runtime2 = new AgentDockRuntime(repos2, {
      sshDetachedTransport,
      streamCoalesce: { maxBytes: 1, maxDelayMs: 0 }
    });
    cleanups.push(async () => { await runtime2.shutdown().catch(() => undefined); repos2.close(); });
    await runtime2.initialize([agent]);

    // While still running, task remains running and startupInterruptedTasks is empty!
    expect(runtime2.getStartupInterruptedTasks()).toEqual([]);
    const midTasks = await repos2.tasks.listBySession(session.id);
    expect(midTasks.find(t => t.id === task.id)?.status).toBe('running');

    // Wait for live stream to finish on runtime2!
    await waitFor(async () => {
      const tasks = await repos2.tasks.listBySession(session.id);
      return tasks.find(t => t.id === task.id)?.status === 'completed';
    }, 8_000);

    const finalTask = (await repos2.tasks.listBySession(session.id)).find(t => t.id === task.id)!;
    expect(finalTask.finalText).toContain('step-2 finished');

    await runtime2.stop(session.id);
  });
});
