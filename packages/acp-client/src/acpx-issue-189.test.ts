import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAcpRuntime, createAgentRegistry, createRuntimeStore } from 'acpx/runtime';
import { AcpxAdapter, isClaudeAgent } from './index.js';

const dirs: string[] = [];
afterEach(async () => Promise.all(dirs.splice(0).map(path => rm(path, { recursive: true, force: true }))));

function createMockRuntime(cwd: string, agentArgv: string[], timeoutMs?: number) {
  return createAcpRuntime({
    cwd,
    sessionStore: createRuntimeStore({ stateDir: join(cwd, '.agentdock', 'acpx') }),
    agentRegistry: createAgentRegistry({ overrides: { mock: agentArgv } }),
    permissionMode: 'approve-all',
    nonInteractivePermissions: 'fail',
    ...(timeoutMs !== undefined ? { timeoutMs } : {})
  });
}

describe('Issue #189: acpx control-plane 20s timeout, first-class steering & claude-acp.mjs detection', () => {
  describe('acpx control-plane timeout protection', () => {
    it('caps AcpRuntimeManager.resolveControlTimeoutMs() at 20s and respects shorter configured values', async () => {
      const cwd = await mkdtemp(join(tmpdir(), 'agentdock-acpx-ctrl-cap-'));
      dirs.push(cwd);

      const longRuntime = createMockRuntime(cwd, [process.execPath], 600_000);
      const defaultRuntime = createMockRuntime(cwd, [process.execPath]);
      const zeroRuntime = createMockRuntime(cwd, [process.execPath], 0);
      const shortRuntime = createMockRuntime(cwd, [process.execPath], 250);

      try {
        expect((await (longRuntime as any).getManager()).resolveControlTimeoutMs()).toBe(20_000);
        expect((await (defaultRuntime as any).getManager()).resolveControlTimeoutMs()).toBe(20_000);
        expect((await (zeroRuntime as any).getManager()).resolveControlTimeoutMs()).toBe(20_000);
        expect((await (shortRuntime as any).getManager()).resolveControlTimeoutMs()).toBe(250);
      } finally {
        await Promise.all([
          longRuntime.shutdown(),
          defaultRuntime.shutdown(),
          zeroRuntime.shutdown(),
          shortRuntime.shutdown()
        ]);
      }
    });

    it('bounds hanging control RPCs on both retained owners and temporary control sessions', async () => {
      const cwd = await mkdtemp(join(tmpdir(), 'agentdock-acpx-ctrl-hang-'));
      dirs.push(cwd);
      const script = join(cwd, 'hang-control-acp.mjs');
      await writeFile(script, `import readline from 'node:readline';
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
const options = [{ id: 'model', category: 'model', type: 'select', currentValue: 'm1', options: [{ value: 'm1', name: 'm1' }, { value: 'm2', name: 'm2' }] }];
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params = {} } = JSON.parse(line);
  if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true }, authMethods: [] } });
  if (method === 'session/new' || method === 'session/load') return send({ jsonrpc: '2.0', id, result: { sessionId: params.sessionId || 'hang-session', configOptions: options } });
  // Intentionally stall session/set_mode and session/set_config_option forever.
});`, 'utf8');

      const runtime = createMockRuntime(cwd, [process.execPath, script], 800);
      try {
        const handle = await runtime.ensureSession({ sessionKey: 'hang-ctrl', agent: 'mock', mode: 'persistent', cwd });

        // 1. Retained owner branch in withRuntimeControlSession
        const retainedStart = Date.now();
        await expect(runtime.setMode({ handle, mode: 'default' })).rejects.toThrow(/Timed out after 800ms/);
        expect(Date.now() - retainedStart).toBeLessThan(3_000);

        // Close releases retained owner so next control opens a temporary control session via withConnectedSession.
        await runtime.close({ handle, reason: 'release-retained-owner' });

        // 2. Temporary control session branch in withRuntimeControlSession
        const tempStart = Date.now();
        await expect(runtime.setConfigOption({ handle, key: 'model', value: 'm2' })).rejects.toThrow(/Timed out after 800ms/);
        expect(Date.now() - tempStart).toBeLessThan(4_000);
      } finally {
        await runtime.shutdown();
      }
    });

    it('bounds waitForRuntimeControlSession and active turn controller control calls', async () => {
      const cwd = await mkdtemp(join(tmpdir(), 'agentdock-acpx-turn-ctrl-hang-'));
      dirs.push(cwd);
      const script = join(cwd, 'hang-turn-control-acp.mjs');
      await writeFile(script, `import readline from 'node:readline';
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
const options = [{ id: 'model', category: 'model', type: 'select', currentValue: 'm1', options: [{ value: 'm1', name: 'm1' }, { value: 'm2', name: 'm2' }] }];
let releasePrompt;
readline.createInterface({ input: process.stdin }).on('line', async line => {
  const { id, method, params = {} } = JSON.parse(line);
  if (method === 'initialize') {
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params.protocolVersion,
        agentCapabilities: { loadSession: true },
        authMethods: [],
        _meta: { steering: { supported: true } }
      }
    });
  }
  if (method === 'session/new' || method === 'session/load') {
    return send({ jsonrpc: '2.0', id, result: { sessionId: params.sessionId || 'turn-hang-session', configOptions: options } });
  }
  if (method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'holding' } } } });
    await new Promise(resolve => { releasePrompt = resolve; });
    return send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
  }
  if (method === 'session/cancel') {
    releasePrompt?.();
    return;
  }
  // Intentionally stall session/set_mode, session/set_config_option, and _session/steering.
});`, 'utf8');

      const runtime = createMockRuntime(cwd, [process.execPath, script], 800);
      try {
        const manager = await (runtime as any).getManager();

        // 1. waitForRuntimeControlSession bounds a stalled task.sessionReady.promise
        const waitStart = Date.now();
        await expect(manager.waitForRuntimeControlSession(
          { sessionReady: { promise: new Promise<void>(() => undefined) } },
          { client: { hasActivePrompt: () => false } }
        )).rejects.toThrow(/Timed out after 800ms/);
        expect(Date.now() - waitStart).toBeLessThan(2_500);

        // 2. Active turn controller bounds setMode, setModel, setConfigOption, and steer
        const handle = await runtime.ensureSession({ sessionKey: 'turn-ctrl', agent: 'mock', mode: 'persistent', cwd });
        const turn = runtime.startTurn({
          handle,
          text: 'hold',
          mode: 'prompt',
          requestId: 'req-hang-ctrl',
          timeoutMs: 0
        });
        await turn.promptStarted;
        const iterator = turn.events[Symbol.asyncIterator]();
        await iterator.next();

        await expect(runtime.setMode({ handle, mode: 'default' })).rejects.toThrow(/Timed out after 800ms/);
        await expect(runtime.setModel({ handle, model: 'm2' })).rejects.toThrow(/Timed out after 800ms/);
        await expect(runtime.setConfigOption({ handle, key: 'model', value: 'm2' })).rejects.toThrow(/Timed out after 800ms/);
        await expect(runtime.steer({ handle, text: 'nudge' })).rejects.toThrow(/Timed out after 800ms/);

        await turn.cancel({ reason: 'done' });
        await turn.result;
      } finally {
        await runtime.shutdown();
      }
    });
  });

  describe('first-class acpx steering chain and AcpxAdapter compatibility', () => {
    it('routes AcpxRuntime.steer end-to-end across injected, promptRequired, unadvertised, and unexpected outcomes', async () => {
      const cwd = await mkdtemp(join(tmpdir(), 'agentdock-acpx-steer-direct-'));
      dirs.push(cwd);
      const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');

      // 1. Injected & idle before turn
      const injectedRuntime = createAcpRuntime({
        cwd,
        sessionStore: createRuntimeStore({ stateDir: join(cwd, 'store-injected') }),
        agentRegistry: createAgentRegistry({ overrides: { mock: [process.execPath, fixture] } }),
        agentProcessEnv: { mock_acp_steering: 'injected', mock_acp_hold_prompt_ms: '3000' },
        permissionMode: 'approve-all',
        nonInteractivePermissions: 'fail',
        timeoutMs: 10_000
      });
      try {
        const handle = await injectedRuntime.ensureSession({ sessionKey: 'steer-ok', agent: 'mock', mode: 'persistent', cwd });
        expect(await injectedRuntime.steer({ handle, text: 'before turn' })).toEqual({
          outcome: 'promptRequired',
          reason: 'no_active_turn'
        });

        const turn = injectedRuntime.startTurn({
          handle,
          text: 'hold-for-steer base prompt',
          mode: 'prompt',
          requestId: 'req-steer-1',
          timeoutMs: 0
        });
        await turn.promptStarted;
        const collected: string[] = [];
        const drain = (async () => {
          for await (const event of turn.events) {
            if (event.type === 'text_delta' && event.stream !== 'thought') collected.push(event.text);
          }
        })();
        // Wait briefly for mock agent to register the held turn after prompt request is written
        await new Promise(resolve => setTimeout(resolve, 120));
        expect(await injectedRuntime.steer({ handle, text: 'prioritize unit tests' })).toEqual({
          outcome: 'injected'
        });
        const turnResult = await turn.result;
        await drain;
        expect(turnResult.status).toBe('completed');
        expect(collected.join('')).toContain('| steered: prioritize unit tests');
      } finally {
        await injectedRuntime.shutdown();
      }

      // 2. Unadvertised steering returns unsupported without sending _session/steering
      const unadvertisedRuntime = createAcpRuntime({
        cwd,
        sessionStore: createRuntimeStore({ stateDir: join(cwd, 'store-unadv') }),
        agentRegistry: createAgentRegistry({ overrides: { mock: [process.execPath, fixture] } }),
        agentProcessEnv: { mock_acp_steering: 'unadvertised', mock_acp_hold_prompt_ms: '400' },
        permissionMode: 'approve-all',
        nonInteractivePermissions: 'fail',
        timeoutMs: 10_000
      });
      try {
        const handle = await unadvertisedRuntime.ensureSession({ sessionKey: 'steer-unadv', agent: 'mock', mode: 'persistent', cwd });
        const turn = unadvertisedRuntime.startTurn({
          handle,
          text: 'hold-for-steer unadv',
          mode: 'prompt',
          requestId: 'req-steer-2',
          timeoutMs: 0
        });
        await turn.promptStarted;
        expect(await unadvertisedRuntime.steer({ handle, text: 'ignored' })).toMatchObject({
          outcome: 'unsupported'
        });
        await turn.result;
      } finally {
        await unadvertisedRuntime.shutdown();
      }

      // 3. Unexpected outcome from _session/steering throws validation error
      const badOutcomeScript = join(cwd, 'bad-steer-outcome.mjs');
      await writeFile(badOutcomeScript, `import readline from 'node:readline';
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
let releasePrompt;
readline.createInterface({ input: process.stdin }).on('line', async line => {
  const { id, method, params = {} } = JSON.parse(line);
  if (method === 'initialize') {
    return send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, agentCapabilities: {}, authMethods: [], _meta: { steering: { supported: true } } } });
  }
  if (method === 'session/new') return send({ jsonrpc: '2.0', id, result: { sessionId: 'bad-steer-s1' } });
  if (method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'ready' } } } });
    await new Promise(resolve => { releasePrompt = resolve; });
    return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
  if (method === '_session/steering') {
    releasePrompt?.();
    return send({ jsonrpc: '2.0', id, result: { outcome: 'startedNewTurn' } });
  }
});`, 'utf8');

      const badOutcomeRuntime = createMockRuntime(cwd, [process.execPath, badOutcomeScript], 5_000);
      try {
        const handle = await badOutcomeRuntime.ensureSession({ sessionKey: 'steer-bad', agent: 'mock', mode: 'persistent', cwd });
        const turn = badOutcomeRuntime.startTurn({
          handle,
          text: 'hold',
          mode: 'prompt',
          requestId: 'req-steer-3',
          timeoutMs: 0
        });
        await turn.promptStarted;
        await expect(badOutcomeRuntime.steer({ handle, text: 'invalid outcome' })).rejects.toThrow(/Unexpected _session\/steering outcome: startedNewTurn/);
        await turn.result;
      } finally {
        await badOutcomeRuntime.shutdown();
      }
    });

    it('uses runtime.steer without reflecting liveClients and keeps inspectSteeringClient fallback when runtime.steer is absent', async () => {
      const cwd = await mkdtemp(join(tmpdir(), 'agentdock-acp-steer-prefer-'));
      dirs.push(cwd);
      const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
      const events: any[] = [];
      const adapter = new AcpxAdapter({
        id: 'mock',
        name: 'Mock',
        command: process.execPath,
        args: [fixture],
        protocol: 'acp',
        cwd,
        env: { mock_acp_steering: 'injected', mock_acp_hold_prompt_ms: '3000' },
        permissionMode: 'full-trust',
        timeout: 10,
        capabilities: { pause: false, resume: true },
        builtin: false
      }, { onEvent: event => events.push(event) });

      // Before start()/handshake, supportsMidTurnSteering must remain unknown (undefined), not blindly true.
      expect(adapter.supportsMidTurnSteering()).toBeUndefined();

      try {
        await adapter.start();
        expect(adapter.supportsMidTurnSteering()).toBe(true);

        const internal = adapter as unknown as {
          runtime: { steer?: (...args: any[]) => Promise<any> };
          inspectSteeringClient: () => Promise<any>;
        };
        const steerSpy = vi.spyOn(internal.runtime, 'steer' as any);
        const inspectSpy = vi.spyOn(internal, 'inspectSteeringClient');

        const activeTurn = adapter.send('hold-for-steer first-class');
        await expect.poll(() => events.some(e => e.type === 'thinking')).toBe(true);
        expect(await adapter.steerMidTurn('via runtime.steer')).toEqual({ outcome: 'injected' });
        await activeTurn;

        expect(steerSpy).toHaveBeenCalledTimes(1);
        expect(inspectSpy).not.toHaveBeenCalled();

        // Now verify compatibility fallback when runtime.steer is absent
        events.length = 0;
        const legacyRuntime = Object.create(internal.runtime);
        Object.defineProperty(legacyRuntime, 'steer', { value: undefined, configurable: true });
        (adapter as unknown as { runtime: unknown }).runtime = legacyRuntime;

        const fallbackTurn = adapter.send('hold-for-steer legacy fallback');
        await expect.poll(() => events.some(e => e.type === 'thinking')).toBe(true);
        expect(await adapter.steerMidTurn('via inspectSteeringClient')).toEqual({ outcome: 'injected' });
        await fallbackTurn;
        expect(inspectSpy).toHaveBeenCalledTimes(1);
      } finally {
        await adapter.stop();
      }
    });
  });

  describe('claude-acp.mjs & agent.command recognition', () => {
    it('recognizes Claude ACP across id, agent.command, and agent.args', () => {
      expect(isClaudeAgent({ id: 'claude', command: 'node', args: [] })).toBe(true);
      expect(isClaudeAgent({ id: 'claude-code', command: 'node', args: [] })).toBe(true);
      expect(isClaudeAgent({ id: 'custom', command: '/usr/local/bin/claude-agent-acp', args: [] })).toBe(true);
      expect(isClaudeAgent({ id: 'custom', command: '/opt/agentdock/claude-acp.mjs', args: [] })).toBe(true);
      expect(isClaudeAgent({ id: 'custom', command: 'claude-code-acp', args: [] })).toBe(true);
      expect(isClaudeAgent({ id: 'custom', command: process.execPath, args: ['/tmp/agents/claude-acp.mjs'] })).toBe(true);
      expect(isClaudeAgent({ id: 'codex', command: process.execPath, args: ['/tmp/agents/codex-acp.mjs'] })).toBe(false);
      expect(isClaudeAgent({ id: 'custom', command: process.execPath, args: ['/tmp/agents/other-acp.mjs'] })).toBe(false);
    });

    it('detects claude-acp.mjs in acpx isClaudeAcpCommand and syncs Claude mode when matched via agent.command', async () => {
      const cwd = await mkdtemp(join(tmpdir(), 'agentdock-claude-script-detect-'));
      dirs.push(cwd);

      const claudeScript = join(cwd, 'claude-acp.mjs');
      const otherScript = join(cwd, 'other-acp.mjs');
      const claudeMetaLog = join(cwd, 'claude-meta.jsonl');
      const otherMetaLog = join(cwd, 'other-meta.jsonl');
      const scriptBody = (logPath: string) => `#!${process.execPath}
import { appendFileSync } from 'node:fs';
import readline from 'node:readline';
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
let currentMode = 'auto';
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params = {} } = JSON.parse(line);
  appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ method, params }) + '\\n');
  if (method === 'initialize') {
    return send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true }, authMethods: [] } });
  }
  if (method === 'session/new' || method === 'session/load') {
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: params.sessionId || 'claude-detect-s1',
        modes: { currentModeId: currentMode, availableModes: [{ id: 'auto', name: 'auto' }, { id: 'default', name: 'default' }, { id: 'bypassPermissions', name: 'bypassPermissions' }] }
      }
    });
  }
  if (method === 'session/set_mode') {
    currentMode = params.modeId;
    return send({ jsonrpc: '2.0', id, result: {} });
  }
  if (method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'mode=' + currentMode } } } });
    return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});
`;
      await writeFile(claudeScript, scriptBody(claudeMetaLog), 'utf8');
      await chmod(claudeScript, 0o755);
      await writeFile(otherScript, scriptBody(otherMetaLog), 'utf8');

      // 1. Direct AcpxAdapter with custom id + agent.command pointing to claude-acp.mjs (empty args):
      //    - AcpxAdapter.isClaudeAgent() matches agent.command -> sends session/set_mode bypassPermissions
      //    - acpx isClaudeAcpCommand() matches claude-acp.mjs -> includes _meta.claudeCode.options.settingSources
      const texts: string[] = [];
      const adapter = new AcpxAdapter({
        id: 'custom-claude-wrapper',
        name: 'Custom Claude',
        command: claudeScript,
        args: [],
        protocol: 'acp',
        cwd,
        env: {},
        permissionMode: 'full-trust',
        timeout: 10,
        capabilities: { pause: false, resume: true },
        builtin: false
      }, { sessionKey: 'claude-cmd-detect', onEvent: e => { if (e.type === 'text') texts.push(e.data.text); } });

      try {
        await adapter.start();
        await adapter.send('verify');
      } finally {
        await adapter.stop({ discardSession: true });
      }

      expect(texts.join('')).toBe('mode=bypassPermissions');
      const claudeOps = (await readFile(claudeMetaLog, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
      const claudeNew = claudeOps.find(op => op.method === 'session/new');
      expect(claudeNew?.params?._meta?.claudeCode?.options?.settingSources).toEqual(
        expect.arrayContaining(['project', 'local'])
      );
      expect(claudeOps.some(op => op.method === 'session/set_mode' && op.params?.modeId === 'bypassPermissions')).toBe(true);

      // 2. Also verify node + [claude-acp.mjs] in args is recognized by acpx isClaudeAcpCommand,
      //    while node + [other-acp.mjs] is NOT tagged with claudeCode options.
      const claudeArgLog = join(cwd, 'claude-arg-meta.jsonl');
      await writeFile(claudeScript, scriptBody(claudeArgLog), 'utf8');
      const argRuntime = createMockRuntime(cwd, [process.execPath, claudeScript], 10_000);
      const otherRuntime = createMockRuntime(cwd, [process.execPath, otherScript], 10_000);
      try {
        await argRuntime.ensureSession({ sessionKey: 'claude-arg-detect', agent: 'mock', mode: 'persistent', cwd });
        await otherRuntime.ensureSession({ sessionKey: 'other-arg-detect', agent: 'mock', mode: 'persistent', cwd });
      } finally {
        await argRuntime.shutdown();
        await otherRuntime.shutdown();
      }

      const claudeArgOps = (await readFile(claudeArgLog, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
      const claudeArgNew = claudeArgOps.find(op => op.method === 'session/new');
      expect(claudeArgNew?.params?._meta?.claudeCode?.options?.settingSources).toEqual(
        expect.arrayContaining(['project', 'local'])
      );

      const otherOps = (await readFile(otherMetaLog, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
      const otherNew = otherOps.find(op => op.method === 'session/new');
      expect(otherNew?.params?._meta?.claudeCode).toBeUndefined();
    });
  });
});
