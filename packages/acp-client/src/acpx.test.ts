import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRuntimeStore } from 'acpx/runtime';
import { AcpxAdapter, TurnTimingTracker, buildAcpxSessionOptions, isModelUnavailableError, normalizeAcpxEvent, normalizeAcpxUsageEntry, parseUnadvertisedModelFallback, renderAgentCommand, resolveTurnTimeouts } from './index.js';

const dirs: string[] = [];
afterEach(async () => Promise.all(dirs.splice(0).map(path => rm(path, { recursive: true, force: true }))));

describe('turn idle timeouts', () => {
  it('caps the tool-call window at 30 minutes for the shared default timeout of 600s', () => {
    // 共享默认 timeout=600（packages/shared/src/index.ts）。此前实现为 idle*30，
    // 得到 18,000,000ms（5 小时），与注释所称的 30 分钟不符。
    const { idle, toolCall } = resolveTurnTimeouts(600);
    expect(idle).toBe(600_000);
    expect(toolCall).toBe(30 * 60_000);
    expect(toolCall).not.toBe(600_000 * 30);
  });

  it('never scales the stuck-tool window up as the configured timeout shrinks', () => {
    // 配小 timeout 是为了更快失败，不能反而拉长卡死窗口。
    const short = resolveTurnTimeouts(60);
    const long = resolveTurnTimeouts(600);
    expect(short.idle).toBeLessThan(long.idle);
    expect(short.toolCall).toBeLessThanOrEqual(long.toolCall);
    expect(short.toolCall).toBe(30 * 60_000);
  });

  it('lets an idle timeout longer than 30 minutes win', () => {
    const { idle, toolCall } = resolveTurnTimeouts(45 * 60);
    expect(idle).toBe(45 * 60_000);
    expect(toolCall).toBe(45 * 60_000);
  });
});

describe('acpx ACP boundary', () => {
  it('switches to a newly advertised model when the persisted catalog is stale', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-stale-model-catalog-')); dirs.push(cwd);
    const fixture = join(cwd, 'agent.mjs');
    await writeFile(fixture, `import readline from 'node:readline';
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
const options = currentValue => [{ id: 'model', category: 'model', currentValue, options: ['model-a', 'model-b'].map(value => ({ value, name: value })) }];
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params = {} } = JSON.parse(line);
  if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true }, authMethods: [] } });
  if (method === 'session/new' || method === 'session/load') return send({ jsonrpc: '2.0', id, result: { sessionId: params.sessionId || 'model-session', configOptions: options('model-a') } });
  if (method === 'session/set_config_option') return send(params.value === 'model-b'
    ? { jsonrpc: '2.0', id, result: { configOptions: options('model-b') } }
    : { jsonrpc: '2.0', id, error: { code: -32602, message: 'Unsupported model' } });
});`);
    const adapter = new AcpxAdapter({ id: 'mock', name: 'Mock', command: process.execPath, args: [fixture], protocol: 'acp', cwd, env: {}, model: 'model-a', permissionMode: 'deny-all', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false }, { sessionKey: 'stale-model-catalog', onEvent() {} });
    try {
      await adapter.start();
      const store = createRuntimeStore({ stateDir: join(cwd, '.agentdock', 'acpx') });
      const record = (await store.load('stale-model-catalog'))!;
      record.acpx!.config_options!.find(option => option.id === 'model')!.options = [{ value: 'model-a', name: 'model-a' }];
      await store.save(record);
      await expect(adapter.setModel('model-b')).resolves.toBeUndefined();
      expect(adapter.agent.model).toBe('model-b');
    } finally { await adapter.stop({ discardSession: true }); }
  });

  it('reuses cached configOptions during live switches and syncs dormant model/reasoningEffort changes on wake', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-dormant-sync-')); dirs.push(cwd);
    const fixture = join(cwd, 'agent.mjs');
    const logFile = join(cwd, 'ops.jsonl');
    await writeFile(fixture, `import readline from 'node:readline';
import { appendFileSync } from 'node:fs';
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
let currentModel = 'model-a';
let currentEffort = 'medium';
const options = () => [
  { id: 'model', category: 'model', type: 'select', currentValue: currentModel, options: ['model-a', 'model-b'].map(value => ({ value, name: value })) },
  { id: 'effort', category: 'thought_level', type: 'select', currentValue: currentEffort, options: ['low', 'medium', 'high'].map(value => ({ value, name: value })) }
];
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params = {} } = JSON.parse(line);
  appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ method, params }) + '\\n');
  if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true }, authMethods: [] } });
  if (method === 'session/new' || method === 'session/load') return send({ jsonrpc: '2.0', id, result: { sessionId: params.sessionId || 'dormant-sync', configOptions: options() } });
  if (method === 'session/set_config_option') {
    if (params.configId === 'model') currentModel = params.value;
    if (params.configId === 'effort') currentEffort = params.value;
    return send({ jsonrpc: '2.0', id, result: { configOptions: options() } });
  }
  if (method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: currentModel + ':' + currentEffort } } } });
    return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});`);
    const baseAgent = { id: 'mock', name: 'Mock', command: process.execPath, args: [fixture], protocol: 'acp' as const, cwd, env: {}, permissionMode: 'deny-all' as const, timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
    const first = new AcpxAdapter({ ...baseAgent, model: 'model-a', reasoningEffort: 'low' }, { sessionKey: 'dormant-sync', onEvent() {} });
    try {
      await first.start();
      expect(first.getConfigOptions()?.find(o => o.id === 'model')?.currentValue).toBe('model-a');
      await first.setReasoningEffort('high');
      expect(first.getConfigOptions()?.find(o => o.id === 'effort')?.currentValue).toBe('high');
      await first.stop();
    } catch (error) {
      await first.stop({ discardSession: true });
      throw error;
    }

    // 模拟休眠期间仅改 SQLite（模型 model-a -> model-b，思考深度 high -> low），下次唤醒时一次到位同步到持久记录。
    const texts: string[] = [];
    const woken = new AcpxAdapter({ ...baseAgent, model: 'model-b', reasoningEffort: 'low' }, { sessionKey: 'dormant-sync', onEvent: e => { if (e.type === 'text') texts.push(e.data.text); } });
    try {
      await woken.start();
      await woken.send('check');
      expect(texts.join('')).toBe('model-b:low');
    } finally { await woken.stop({ discardSession: true }); }
  });

  it('applies Codex full access before prompts and restores or revokes it across persistent sessions', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-codex-mode-')); dirs.push(cwd);
    const log = join(cwd, 'requests.jsonl');
    const agent = { id: 'codex', name: 'Codex', command: process.execPath, args: [resolve('tests/fixtures/mock-acp-agent.mjs')], protocol: 'acp' as const, cwd, env: { mock_echo_mode: '1', mock_request_log: log }, permissionMode: 'full-trust' as const, timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
    const events: any[] = [];
    const options = { sessionKey: 'codex-mode-regression', onEvent: (event: any) => events.push(event) };
    const adapter = new AcpxAdapter(agent, options);
    try {
      await adapter.start();
      await adapter.send('first');
      await adapter.stop();
      await adapter.resume();
      await adapter.send('resumed');
      adapter.setPermissionMode('ask');
      await adapter.send('restricted');
      expect(events.filter(event => event.type === 'text').map(event => event.data.text)).toEqual([
        'Mock reply: first mode=agent-full-access', 'Mock reply: resumed mode=agent-full-access', 'Mock reply: restricted mode=read-only'
      ]);
    } finally { await adapter.stop(); }
    // 同一个持久化会话以更低权限重新打开，也不得继承旧的 full-access。
    const restricted = new AcpxAdapter({ ...agent, permissionMode: 'deny-all' }, options);
    try { await restricted.start(); await restricted.send('reopened'); }
    finally { await restricted.stop(); }
    expect(events.filter(event => event.type === 'text').at(-1)?.data.text).toContain('mode=read-only');
    let mode = 'agent';
    for (const request of (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line))) {
      if (request.method === 'session/set_mode') mode = request.params.modeId;
      if (request.method === 'session/prompt') {
        const text = request.params.prompt[0].text;
        expect(mode).toBe(['first', 'resumed'].includes(text) ? 'agent-full-access' : 'read-only');
      }
    }
  });

  it('fails without sending a Codex prompt when the permission mode is rejected', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-codex-mode-rejected-')); dirs.push(cwd);
    const log = join(cwd, 'requests.jsonl');
    const adapter = new AcpxAdapter({ id: 'codex', name: 'Codex', command: process.execPath, args: [resolve('tests/fixtures/mock-acp-agent.mjs')], protocol: 'acp', cwd, env: { mock_reject_mode: '1', mock_request_log: log }, permissionMode: 'full-trust', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false }, { onEvent: () => {} });
    try { await expect(adapter.send('must not execute')).rejects.toThrow('无法将 Codex 权限模式设为 agent-full-access'); }
    finally { await adapter.stop(); }
    expect(await readFile(log, 'utf8')).not.toContain('session/prompt');
  });

  it('syncs Claude ACP mode before every prompt so auto mode cannot bypass full-trust', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-claude-mode-')); dirs.push(cwd);
    const log = join(cwd, 'requests.jsonl');
    const agent = {
      id: 'claude', name: 'Claude', command: process.execPath,
      args: [resolve('tests/fixtures/mock-acp-agent.mjs')], protocol: 'acp' as const, cwd,
      env: { mock_echo_mode: '1', mock_request_log: log, mock_mode_ids: 'default,bypassPermissions' },
      permissionMode: 'full-trust' as const, timeout: 10, capabilities: { pause: false, resume: true }, builtin: false
    };
    const texts: string[] = [];
    const adapter = new AcpxAdapter(agent, { sessionKey: 'claude-mode-regression', onEvent: event => { if (event.type === 'text') texts.push(event.data.text); } });
    try {
      await adapter.start();
      await adapter.send('full-trust');
      adapter.setPermissionMode('ask');
      await adapter.send('ask');
      adapter.setRiskPolicy({ enabled: true, authorized: false, pattern: 'rm -rf' });
      adapter.setPermissionMode('full-trust');
      await adapter.send('risk-policy');
      adapter.setRiskPolicy(undefined);
      await adapter.send('full-trust-again');
    } finally { await adapter.stop(); }
    expect(texts).toEqual([
      'Mock reply: full-trust mode=bypassPermissions',
      'Mock reply: ask mode=default',
      'Mock reply: risk-policy mode=default',
      'Mock reply: full-trust-again mode=bypassPermissions'
    ]);
    const requests = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    let currentMode = '';
    const modesBeforePrompts: string[] = [];
    for (const request of requests) {
      if (request.method === 'session/set_mode') currentMode = request.params.modeId;
      if (request.method === 'session/prompt') modesBeforePrompts.push(currentMode);
    }
    expect(modesBeforePrompts).toEqual(['bypassPermissions', 'default', 'default', 'bypassPermissions']);
  });

  it('falls back to Claude default mode when bypassPermissions is disabled', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-claude-mode-fallback-')); dirs.push(cwd);
    const texts: string[] = [];
    const adapter = new AcpxAdapter({
      id: 'claude', name: 'Claude', command: process.execPath,
      args: [resolve('tests/fixtures/mock-acp-agent.mjs')], protocol: 'acp', cwd,
      env: { mock_echo_mode: '1', mock_mode_ids: 'default,auto' },
      permissionMode: 'full-trust', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false
    }, { sessionKey: 'claude-mode-fallback', onEvent: event => { if (event.type === 'text') texts.push(event.data.text); } });
    try {
      await adapter.start();
      await adapter.send('fallback');
    } finally { await adapter.stop(); }
    expect(texts).toEqual(['Mock reply: fallback mode=default']);
  });

  it('initializes a custom Mock ACP agent and streams normalized events', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-acp-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const events: any[] = [];
    const adapter = new AcpxAdapter({ id: 'mock', name: 'Mock ACP', command: process.execPath, args: [fixture], protocol: 'acp', cwd, env: {}, permissionMode: 'deny-all', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false }, { onEvent: e => events.push(e) });
    await adapter.start();
    await adapter.send('hello');
    expect(events.some(e => e.type === 'thinking')).toBe(true);
    expect(events.some(e => e.type === 'tool_call' && e.data.id === 'mock-tool-1')).toBe(true);
    expect(events.some(e => e.type === 'tool_result' && e.data.id === 'mock-tool-1')).toBe(true);
    expect(events.some(e => e.type === 'text' && e.data.text.includes('Mock reply'))).toBe(true);
    await adapter.stop();
  });

  it('treats timeout as inactivity and lets an active turn exceed its configured duration', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-acp-active-timeout-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const events: any[] = [];
    const adapter = new AcpxAdapter({ id: 'mock', name: 'Mock ACP', command: process.execPath, args: [fixture], protocol: 'acp', cwd, env: {}, permissionMode: 'deny-all', timeout: 2, capabilities: { pause: false, resume: true }, builtin: false }, { onEvent: event => events.push(event) });
    await adapter.start();
    await expect(adapter.send('active longer than timeout')).resolves.toBeUndefined();
    expect(events.filter(event => event.type === 'thinking')).toHaveLength(3);
    expect(events.some(event => event.type === 'text' && event.data.text === 'long task completed')).toBe(true);
    await adapter.stop();
  });

  it('maps ACP cancel to acpx cancel and retains the session', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-cancel-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const adapter = new AcpxAdapter({ id: 'mock', name: 'Mock', command: process.execPath, args: [fixture], protocol: 'acp', cwd, env: {}, permissionMode: 'deny-all', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false }, { onEvent() {} });
    await adapter.start(); await adapter.interrupt(); await adapter.resume(); await adapter.stop();
  });

  it('resolves a live ACP permission request from an external Web decision', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-permission-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs'); const events: any[] = [];
    const adapter = new AcpxAdapter({ id: 'mock', name: 'Mock', command: process.execPath, args: [fixture], protocol: 'acp', cwd, env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false }, { onEvent: e => events.push(e) });
    await adapter.start(); const sending = adapter.send('request permission');
    await expect.poll(() => events.find(e => e.type === 'permission_request')?.data.id).toBe('permission-tool');
    expect(await adapter.resolvePermission('permission-tool', true)).toBe(true); await sending;
    expect(events.some(e => e.type === 'text' && e.data.text.includes('selected'))).toBe(true); await adapter.stop();
  });

  it('auto-approves ACP permission requests in full-trust mode', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-full-trust-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs'); const events: any[] = [];
    const adapter = new AcpxAdapter({ id: 'mock', name: 'Mock', command: process.execPath, args: [fixture], protocol: 'acp', cwd, env: {}, permissionMode: 'full-trust', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false }, { onEvent: event => events.push(event) });
    await adapter.start(); await adapter.send('request permission');
    expect(events.some(event => event.type === 'text' && event.data.text.includes('selected'))).toBe(true);
    expect(events.some(event => event.type === 'permission_request')).toBe(false);
    await adapter.stop();
  });

  it('rejects a matching ACP permission before it reaches the Web approval UI', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-risk-gate-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs'); const events: any[] = [];
    const adapter = new AcpxAdapter({ id: 'mock', name: 'Mock', command: process.execPath, args: [fixture], protocol: 'acp', cwd, env: {}, permissionMode: 'full-trust', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false }, { onEvent: event => events.push(event) });
    adapter.setRiskPolicy({ enabled: true, authorized: false, pattern: 'Edit\\s+a\\s+file', actorEmail: 'user@example.com' });
    await adapter.start();
    await adapter.send('request permission');
    expect(events).toContainEqual(expect.objectContaining({ type: 'permission_request', data: expect.objectContaining({ id: 'permission-tool', status: 'rejected', title: expect.stringContaining('AgentDock') }) }));
    expect(events.some(event => event.type === 'permission_request' && event.data.status === 'pending')).toBe(false);
    expect(await adapter.resolvePermission('permission-tool', true)).toBe(false);
    await adapter.stop();
  });

  it('hard-stops an active turn even while permission is pending', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-hard-stop-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs'); const events: any[] = [];
    const adapter = new AcpxAdapter({ id: 'mock', name: 'Mock', command: process.execPath, args: [fixture], protocol: 'acp', cwd, env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false }, { onEvent: event => events.push(event) });
    await adapter.start(); const sending = adapter.send('request permission');
    await expect.poll(() => events.some(event => event.type === 'permission_request')).toBe(true);
    await expect(adapter.stop()).resolves.toBeUndefined();
    await expect(sending).resolves.toBeUndefined();
  });

  it('recreates a persistent ACP session when the agent no longer recognizes its id', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-stale-session-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const config = { id: 'mock', name: 'Mock', command: process.execPath, args: [fixture], protocol: 'acp' as const, cwd, env: { mock_acp_reject_unknown_load: '1' }, permissionMode: 'deny-all' as const, timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
    const first = new AcpxAdapter(config, { sessionKey: 'same-agentdock-session', onEvent() {} });
    await first.start(); await first.stop();
    const second = new AcpxAdapter(config, { sessionKey: 'same-agentdock-session', onEvent() {} });
    await expect(second.start()).resolves.toBeUndefined();
    await expect(second.send('after stale session')).resolves.toBeUndefined();
    await second.stop();
  });

  it('propagates missing persistent session errors from send() when recoverMissingSessionOnSend is false (#198)', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-stale-session-delegate-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const config = { id: 'mock', name: 'Mock', command: process.execPath, args: [fixture], protocol: 'acp' as const, cwd, env: { mock_acp_reject_unknown_load: '1' }, permissionMode: 'deny-all' as const, timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
    const first = new AcpxAdapter(config, { sessionKey: 'delegated-stale-session', onEvent() {} });
    await first.start(); await first.stop();
    const second = new AcpxAdapter(config, {
      sessionKey: 'delegated-stale-session',
      recoverMissingSessionOnSend: false,
      onEvent() {}
    });
    try {
      await expect(second.start()).resolves.toBeUndefined();
      await expect(second.send('after stale session')).rejects.toThrow(/resource not found|could not be resumed/i);
      // 未在 send() 内静默重建，不得把 sessionRebuiltOnLastStart 残留到下一轮。
      expect(second.consumeSessionRebuilt()).toBe(false);
    } finally {
      await second.stop({ discardSession: true });
    }
  });

  // 线上事故：配置里存了 Agent 不支持的模型（"auto_model/alwaysday1"，实际只有 "alwaysday1"），
  // acpx 直接拒绝建会话 → 整个 Session 起不来。而模型列表本身要靠这个 Agent 才能查，
  // 用户被锁死在「改不了配置」里。一个写错的模型配置不该让机器人彻底不可用。
  it('falls back to the agent default model instead of failing to start on an unadvertised model', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-bad-model-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const events: any[] = [];
    const adapter = new AcpxAdapter(
      { id: 'mock', name: 'Mock', command: process.execPath, args: [fixture], protocol: 'acp', cwd, env: {}, model: 'auto_model/does-not-exist', permissionMode: 'deny-all', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false },
      { onEvent: event => events.push(event) }
    );
    await expect(adapter.start()).resolves.toBeUndefined();
    const fallback = events.find(event => event.type === 'status' && event.data?.state === 'model_fallback');
    expect(fallback?.data).toMatchObject({ rejectedModel: 'auto_model/does-not-exist' });
    expect(fallback?.data?.message).toContain('auto_model/does-not-exist');
    // 退回默认模型后会话可用，而不是整个 Session 失败。
    await expect(adapter.send('still works')).resolves.toBeUndefined();
    await adapter.stop();
  });

  it('does not silently replace an explicit Codex model if the adapter still rejects it', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-codex-rejected-model-')); dirs.push(cwd);
    const events: any[] = [];
    const adapter = new AcpxAdapter({ id: 'codex', name: 'Codex', command: process.execPath, args: [resolve('tests/fixtures/mock-acp-agent.mjs')], protocol: 'acp', cwd, env: {}, model: 'gateway-selected', permissionMode: 'deny-all', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false }, { sessionKey: `codex-rejected-${crypto.randomUUID()}`, onEvent: event => events.push(event) });
    try {
      await expect(adapter.start()).rejects.toThrow();
      expect(events.some(event => event.data?.state === 'model_fallback')).toBe(false);
    } finally { await adapter.stop({ discardSession: true }); }
  });

  it('safely renders configurable custom agent argv', () => {
    const command = renderAgentCommand({ id: 'trae', name: 'Trae', command: '/path/with space/trae', args: ['--acp', "it's-safe"], protocol: 'acp', env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false });
    expect(command).toContain("'/path/with space/trae'");
    expect(command).toContain("'it'\\''s-safe'");
  });

  it('passes the selected model into ACP session creation options', () => {
    expect(buildAcpxSessionOptions({ ...agentConfig(), model: 'model-selected-in-web' })).toMatchObject({ model: 'model-selected-in-web' });
  });

  it('persists the system prompt with ACPX keys and reuses it for the same session', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-system-prompt-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const sessionKey = 'system-prompt-session';
    const base = { ...agentConfig(), cwd, command: process.execPath, args: [fixture] };
    const first = new AcpxAdapter({ ...base, systemPrompt: 'original session prompt' }, { sessionKey, onEvent() {} });
    await first.start(); await first.stop();

    const store = createRuntimeStore({ stateDir: join(cwd, '.agentdock', 'acpx') });
    expect((await store.load(sessionKey))?.acpx?.session_options?.system_prompt).toBe('original session prompt');

    const restored = new AcpxAdapter({ ...base, systemPrompt: 'new global prompt' }, { sessionKey, onEvent() {} });
    await restored.start(); await restored.stop();
    expect((await store.load(sessionKey))?.acpx?.session_options?.system_prompt).toBe('original session prompt');
  });

  it('preserves uppercase and mixed-case environment names across persistent sessions', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-env-case-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const sessionKey = 'case-sensitive-environment';
    const env = { AGENTDOCK_TEST_UPPER: 'VaLuE=中文', AgentDock_Test_Mixed: 'MiXeD', agentdock_test_lower: 'lower' };
    const base = { ...agentConfig(), cwd, command: process.execPath, args: [fixture] };
    const events: any[] = [];
    const first = new AcpxAdapter({ ...base, env }, { sessionKey, onEvent: event => events.push(event) });
    try {
      await first.start(); await first.send('inspect test environment');
      expect(JSON.parse(events.filter(event => event.type === 'text').map(event => event.data.text).join(''))).toEqual(env);
    } finally { await first.stop(); }
    const store = createRuntimeStore({ stateDir: join(cwd, '.agentdock', 'acpx') });
    expect((await store.load(sessionKey))?.acpx?.session_options?.env).toEqual(env);
    events.length = 0;
    // A new adapter process restores the saved environment, not the old child.
    const restored = new AcpxAdapter({ ...base, env: {} }, { sessionKey, onEvent: event => events.push(event) });
    try {
      await restored.start(); await restored.send('inspect test environment');
      expect(JSON.parse(events.filter(event => event.type === 'text').map(event => event.data.text).join(''))).toEqual(env);
    } finally { await restored.stop(); }
    expect((await store.load(sessionKey))?.acpx?.session_options?.env).toEqual(env);
  });

  it('persists AgentDock group capability environment with snake_case keys', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-group-env-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const adapter = new AcpxAdapter({
      ...agentConfig(), cwd, command: process.execPath, args: [fixture],
      env: { agentdock_group_tools_url: 'http://127.0.0.1:4310/api/lark/agent-tools', agentdock_group_tools_token: 'scoped-token' }
    }, { sessionKey: 'group-capability-session', onEvent() {} });
    await expect(adapter.start()).resolves.toBeUndefined();
    await adapter.stop();
  });

  it('recreates a persisted ACP session once when its scoped group capability changes', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-group-env-refresh-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const sessionKey = 'group-capability-refresh-session';
    const base = { ...agentConfig(), cwd, command: process.execPath, args: [fixture] };
    const first = new AcpxAdapter({
      ...base,
      env: { agentdock_group_tools_url: 'http://127.0.0.1:4310/api/lark/agent-tools', agentdock_group_tools_token: 'legacy-random-token' }
    }, { sessionKey, onEvent() {} });
    await first.start(); await first.stop();
    const store = createRuntimeStore({ stateDir: join(cwd, '.agentdock', 'acpx') });
    expect((await store.load(sessionKey))?.acpx?.session_options?.env?.agentdock_group_tools_token).toBe('legacy-random-token');

    const second = new AcpxAdapter({
      ...base,
      env: { agentdock_group_tools_url: 'http://127.0.0.1:4310/api/lark/agent-tools', agentdock_group_tools_token: 'v1.stable-token' }
    }, { sessionKey, onEvent() {} });
    await second.start(); await second.stop();
    expect((await store.load(sessionKey))?.acpx?.session_options?.env?.agentdock_group_tools_token).toBe('v1.stable-token');
  });

  it('normalizes raw ACP session/update envelopes', () => {
    expect(normalizeAcpxEvent({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Trae says hi' } } } })).toMatchObject({ type: 'text', data: { text: 'Trae says hi' } });
    const statuslessUpdate = normalizeAcpxEvent({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', title: 'pwd' } } });
    expect(statuslessUpdate).toMatchObject({ type: 'tool_call', data: { id: 'tool-1', name: 'pwd' } });
    // tool_call_update 缺省 status 时不得伪造 running，避免覆写已有终态。
    expect(statuslessUpdate?.data).not.toHaveProperty('status');
    expect(normalizeAcpxEvent({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call', toolCallId: 'tool-read', title: 'File packages/agent-runtime/src/index.ts', kind: 'read', rawInput: { Path: 'packages/agent-runtime/src/index.ts' } } } })).toMatchObject({ type: 'tool_call', data: { id: 'tool-read', name: 'File packages/agent-runtime/src/index.ts', kind: 'read', status: 'running' } });
    expect(normalizeAcpxEvent({ type: 'tool_call', tag: 'tool_call', toolCallId: 'tool-edit', title: 'Edit app.ts', kind: 'edit', status: 'in_progress' })).toMatchObject({ type: 'tool_call', data: { id: 'tool-edit', name: 'Edit app.ts', kind: 'edit', status: 'running' } });
    expect(normalizeAcpxEvent({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed' } } })).toMatchObject({ type: 'tool_result', data: { id: 'tool-1', status: 'completed' } });
    expect(normalizeAcpxEvent({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-2', status: 'cancelled' } } })).toMatchObject({ type: 'tool_result', data: { id: 'tool-2', status: 'failed' } });
    expect(normalizeAcpxEvent({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-3', status: 'error' } } })).toMatchObject({ type: 'tool_result', data: { id: 'tool-3', status: 'failed' } });
    expect(normalizeAcpxEvent({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-4', status: 'done' } } })).toMatchObject({ type: 'tool_result', data: { id: 'tool-4', status: 'completed' } });
    // codex-acp 把命令输出放在 content 文本块里；只读 rawOutput 会让 Codex 工具结果全部变空。
    expect(normalizeAcpxEvent({ jsonrpc: '2.0', method: 'session/update', params: { update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tool-codex',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'stdout line 1\nstdout line 2' } }]
    } } })).toMatchObject({ type: 'tool_result', data: { id: 'tool-codex', output: 'stdout line 1\nstdout line 2', status: 'completed' } });
    expect(normalizeAcpxEvent({ jsonrpc: '2.0', method: 'session/update', params: { update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tool-codex-multi',
      status: 'completed',
      content: [
        { type: 'content', content: { type: 'text', text: 'first' } },
        { type: 'content', content: { type: 'text', text: 'second' } }
      ]
    } } })).toMatchObject({ type: 'tool_result', data: { id: 'tool-codex-multi', output: 'first\nsecond' } });
    // 没有 content 时仍回退 rawOutput / output。
    expect(normalizeAcpxEvent({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-raw', status: 'completed', rawOutput: 'raw output' } } })).toMatchObject({ type: 'tool_result', data: { id: 'tool-raw', output: 'raw output' } });
    // 过滤空/纯空白 agent_thought_chunk 与 thought text_delta，避免切碎连续回答或产生空过程块（#37）
    expect(normalizeAcpxEvent({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '' } } } })).toBeUndefined();
    expect(normalizeAcpxEvent({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '   \n\t  ' } } } })).toBeUndefined();
    expect(normalizeAcpxEvent({ type: 'text_delta', stream: 'thought', text: '  \n ' })).toBeUndefined();
    expect(normalizeAcpxEvent({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '分析源码' } } } })).toEqual({ type: 'thinking', data: { text: '分析源码' } });
    expect(normalizeAcpxEvent({ type: 'status', tag: 'usage_update', used: 1200, size: 200000, breakdown: { totalTokens: 1300 } })).toEqual({ type: 'status', data: { state: 'usage', used: 1200, size: 200000, breakdown: { totalTokens: 1300 }, cost: undefined } });
    expect(normalizeAcpxEvent({ type: 'status', tag: 'available_commands_update', availableCommands: [{ name: 'compact' }] })).toEqual({ type: 'status', data: { state: 'commands', availableCommands: [{ name: 'compact' }] } });
  });

  it('maps context-compaction banners to status events instead of agent messages', () => {
    const chunk = (text: string) => ({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    expect(normalizeAcpxEvent(chunk('Compacting...'))).toEqual({ type: 'status', data: { state: 'compaction', phase: 'start' } });
    expect(normalizeAcpxEvent(chunk('\n\nCompacting completed.'))).toEqual({ type: 'status', data: { state: 'compaction', phase: 'completed' } });
    expect(normalizeAcpxEvent(chunk('\n\nCompacting failed: context window exceeded'))).toEqual({ type: 'status', data: { state: 'compaction', phase: 'failed', detail: 'context window exceeded' } });
    expect(normalizeAcpxEvent(chunk('Compacting failed: upstream 503'))).toEqual({ type: 'status', data: { state: 'compaction', phase: 'failed', detail: 'upstream 503' } });
    expect(normalizeAcpxEvent({ type: 'text_delta', stream: 'output', text: '\n\nCompacting failed: token limit' })).toEqual({
      type: 'status', data: { state: 'compaction', phase: 'failed', detail: 'token limit' }
    });
    // 普通回复文本不应被误判为压缩横幅。
    expect(normalizeAcpxEvent(chunk('Compacting the workspace is done.'))).toMatchObject({ type: 'text', data: { text: 'Compacting the workspace is done.' } });
    expect(normalizeAcpxEvent(chunk('Compacting failed jobs succeeded.'))).toMatchObject({ type: 'text', data: { text: 'Compacting failed jobs succeeded.' } });
  });

  it('maps structured codex compaction updates and skips summary chunks', () => {
    const update = (sessionUpdate: string, fields: Record<string, unknown>) => ({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate, ...fields } } });
    expect(normalizeAcpxEvent(update('compaction_update', { compactionId: 'cmp_1', status: 'in_progress' })))
      .toEqual({ type: 'status', data: { state: 'compaction', phase: 'start', compactionId: 'cmp_1' } });
    expect(normalizeAcpxEvent(update('compaction_update', { compactionId: 'cmp_1', status: 'completed' })))
      .toEqual({ type: 'status', data: { state: 'compaction', phase: 'completed', compactionId: 'cmp_1' } });
    expect(normalizeAcpxEvent(update('compaction_update', { compactionId: 'cmp_2', status: 'failed', error: 'context window exceeded' })))
      .toEqual({ type: 'status', data: { state: 'compaction', phase: 'failed', compactionId: 'cmp_2', detail: 'context window exceeded' } });
    expect(normalizeAcpxEvent(update('compaction_update', { compactionId: 'cmp_3', status: 'failed', error: { message: 'structured compaction error' } })))
      .toEqual({ type: 'status', data: { state: 'compaction', phase: 'failed', compactionId: 'cmp_3', detail: 'structured compaction error' } });
    expect(normalizeAcpxEvent(update('compaction_summary_chunk', { compactionId: 'cmp_1', content: { text: 'summary' } })))
      .toEqual({ type: 'status', data: { state: 'compaction', phase: 'summary', compactionId: 'cmp_1' } });
  });

  it('maps cursor-agent stream errors to status instead of assistant text', () => {
    const chunk = (text: string) => ({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    expect(normalizeAcpxEvent(chunk('\n\nError: RetriableError: WritableIterable is closed'))).toEqual({
      type: 'status', data: { state: 'agent_stream_error', detail: 'Error: RetriableError: WritableIterable is closed' }
    });
    expect(normalizeAcpxEvent({ type: 'text_delta', stream: 'output', text: '\n\nError: RetriableError: WritableIterable is closed' })).toEqual({
      type: 'status', data: { state: 'agent_stream_error', detail: 'Error: RetriableError: WritableIterable is closed' }
    });
    expect(normalizeAcpxEvent(chunk('Error: T: WritableIterable is closed'))).toMatchObject({ type: 'status', data: { state: 'agent_stream_error' } });
    expect(normalizeAcpxEvent(chunk('排查一下 Error: RetriableError: WritableIterable is closed'))).toMatchObject({
      type: 'text', data: { text: '排查一下 Error: RetriableError: WritableIterable is closed' }
    });
  });

  it('supports native ACP _session/steering without interrupting an active turn', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-acp-steer-ok-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const events: any[] = [];
    const adapter = new AcpxAdapter({
      id: 'mock', name: 'Mock', command: process.execPath, args: [fixture],
      protocol: 'acp', cwd,
      env: { mock_acp_steering: 'injected', mock_acp_hold_prompt_ms: '4000' },
      permissionMode: 'full-trust', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false
    }, { onEvent: event => events.push(event) });
    try {
      await adapter.start();
      expect(adapter.supportsMidTurnSteering()).toBe(true);
      // 空闲时调用 steerMidTurn 应返回 idle，绝不误报 injected。
      expect(await adapter.steerMidTurn('before turn')).toEqual({ outcome: 'idle', reason: 'no_active_turn' });

      const activeTurn = adapter.send('hold-for-steer initial goal');
      await expect.poll(() => events.some(event => event.type === 'thinking' && String(event.data?.text ?? '').includes('Holding turn'))).toBe(true);
      const steerResult = await adapter.steerMidTurn('focus on security checks');
      expect(steerResult).toEqual({ outcome: 'injected' });
      await expect(activeTurn).resolves.toBeUndefined();

      const textOutput = events.filter(event => event.type === 'text').map(event => event.data.text).join('');
      expect(textOutput).toContain('Mock reply: hold-for-steer initial goal | steered: focus on security checks');
      expect(events.some(event => event.type === 'completed' && event.data?.stopReason === 'end_turn')).toBe(true);
      expect(events.some(event => event.type === 'completed' && event.data?.stopReason === 'cancelled')).toBe(false);
    } finally {
      await adapter.stop();
    }
  });

  it('reports idle outcome when agent responds with promptRequired during mid-turn steering', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-acp-steer-idle-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const events: any[] = [];
    const adapter = new AcpxAdapter({
      id: 'mock', name: 'Mock', command: process.execPath, args: [fixture],
      protocol: 'acp', cwd,
      env: { mock_acp_steering: 'idle', mock_acp_hold_prompt_ms: '400' },
      permissionMode: 'full-trust', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false
    }, { onEvent: event => events.push(event) });
    try {
      await adapter.start();
      expect(adapter.supportsMidTurnSteering()).toBe(true);
      const activeTurn = adapter.send('hold-for-steer race turn');
      await expect.poll(() => events.some(event => event.type === 'thinking')).toBe(true);
      expect(await adapter.steerMidTurn('late guidance')).toEqual({ outcome: 'idle', reason: 'noRunningTurn' });
      expect(await adapter.steer('late guidance 2')).toBe(false);
      await expect(activeTurn).resolves.toBeUndefined();
    } finally {
      await adapter.stop();
    }
  });

  it('detects unadvertised and method-not-found mid-turn steering as unsupported without interrupting', async () => {
    const cwd1 = await mkdtemp(join(tmpdir(), 'agentdock-acp-steer-unadv-')); dirs.push(cwd1);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const events1: any[] = [];
    const unadvertised = new AcpxAdapter({
      id: 'mock', name: 'Mock', command: process.execPath, args: [fixture],
      protocol: 'acp', cwd: cwd1,
      env: { mock_acp_steering: 'unadvertised', mock_acp_hold_prompt_ms: '300' },
      permissionMode: 'full-trust', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false
    }, { onEvent: event => events1.push(event) });
    try {
      await unadvertised.start();
      expect(unadvertised.supportsMidTurnSteering()).toBe(false);
      expect(await unadvertised.steerMidTurn('should reject')).toMatchObject({ outcome: 'unsupported' });
      const activeTurn1 = unadvertised.send('hold-for-steer unadvertised active');
      await expect.poll(() => events1.some(event => event.type === 'thinking')).toBe(true);
      expect(await unadvertised.steerMidTurn('should reject during turn')).toMatchObject({ outcome: 'unsupported' });
      await expect(activeTurn1).resolves.toBeUndefined();
      expect(events1.some(event => event.type === 'completed' && event.data?.stopReason === 'end_turn')).toBe(true);
      expect(events1.some(event => event.type === 'completed' && event.data?.stopReason === 'cancelled')).toBe(false);
    } finally {
      await unadvertised.stop();
    }

    const cwd2 = await mkdtemp(join(tmpdir(), 'agentdock-acp-steer-32601-')); dirs.push(cwd2);
    const events2: any[] = [];
    const methodMissing = new AcpxAdapter({
      id: 'mock', name: 'Mock', command: process.execPath, args: [fixture],
      protocol: 'acp', cwd: cwd2,
      env: { mock_acp_steering: 'unsupported', mock_acp_hold_prompt_ms: '400' },
      permissionMode: 'full-trust', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false
    }, { onEvent: event => events2.push(event) });
    try {
      await methodMissing.start();
      expect(methodMissing.supportsMidTurnSteering()).toBe(true);
      const activeTurn = methodMissing.send('hold-for-steer unsupported rpc');
      await expect.poll(() => events2.some(event => event.type === 'thinking')).toBe(true);
      expect(await methodMissing.steerMidTurn('try rpc')).toMatchObject({ outcome: 'unsupported' });
      expect(methodMissing.supportsMidTurnSteering()).toBe(false);
      await expect(activeTurn).resolves.toBeUndefined();
      expect(events2.some(event => event.type === 'completed' && event.data?.stopReason === 'end_turn')).toBe(true);
    } finally {
      await methodMissing.stop();
    }
  });
});

function agentConfig() {
  return { id: 'mock', name: 'Mock', command: process.execPath, args: [], protocol: 'acp' as const, env: {}, permissionMode: 'ask' as const, timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
}

describe('会话名采集', () => {
  /** 起一个用 mock agent 的会话；`title` 会通过环境变量让 mock 走 session_info_update。 */
  const bootAdapter = async (sessionKey: string, title?: string) => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-session-title-')); dirs.push(cwd);
    const events: any[] = [];
    const adapter = new AcpxAdapter(
      { id: 'mock', name: 'Mock', command: process.execPath, args: [resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs')], protocol: 'acp', cwd, env: title ? { mock_acp_session_title: title } : {}, permissionMode: 'deny-all', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false },
      { sessionKey, onEvent: event => events.push(event) }
    );
    return { adapter, cwd, events, titles: () => events.filter(event => event.type === 'session_title').map(event => event.data.title) };
  };

  // 这条走的是完整真实链路：mock agent 推 session_info_update → acpx 落进会话记录
  // → 适配层在轮次收尾读出来上报。不能靠手写记录文件伪造——acpx 每轮会用内存态重写记录，
  // 手写的标题会在轮次中被它自己覆盖掉（第一版测试就是这么失败的）。
  it('轮次结束后把 acpx 记录里的标题上报出去', async () => {
    const { adapter, titles } = await bootAdapter('title-report', '清理磁盘');
    await adapter.start();
    await adapter.send('清理下电脑磁盘空间');
    // start() 时 agent 还没推过标题，所以只该有一条，且来自轮次收尾。
    expect(titles()).toEqual(['清理磁盘']);
    await adapter.stop();
  });

  it('标题没变不重复上报（Agent 每轮都可能重发同一个名字）', async () => {
    const { adapter, titles } = await bootAdapter('title-dedupe', '同一个名字');
    await adapter.start();
    await adapter.send('第一轮');
    await adapter.send('第二轮');
    expect(titles()).toEqual(['同一个名字']);
    await adapter.stop();
  });

  it('开始一轮前就有的标题在 start() 阶段回填', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-session-title-backfill-')); dirs.push(cwd);
    const config = { id: 'mock', name: 'Mock', command: process.execPath, args: [resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs')], protocol: 'acp' as const, cwd, env: {}, permissionMode: 'deny-all' as const, timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
    // 先跑一次让记录落盘，再把标题写进去，然后新建 adapter 重新打开同一个会话。
    const first = new AcpxAdapter(config, { sessionKey: 'title-backfill', onEvent() {} });
    await first.start(); await first.stop();
    const store = createRuntimeStore({ stateDir: join(cwd, '.agentdock', 'acpx') });
    const record = (await store.load('title-backfill'))!;
    record.title = '老会话的名字';
    await store.save(record);

    const events: any[] = [];
    const second = new AcpxAdapter(config, { sessionKey: 'title-backfill', onEvent: event => events.push(event) });
    await second.start();
    expect(events.filter(event => event.type === 'session_title').map(event => event.data.title)).toEqual(['老会话的名字']);
    await second.stop();
  });

  it('Agent 没给标题时一条都不上报', async () => {
    const { adapter, titles } = await bootAdapter('title-absent');
    await adapter.start();
    await adapter.send('随便聊聊');
    expect(titles()).toEqual([]);
    await adapter.stop();
  });

  it('Issue #146：session_info_update.title 为协议/飞书信封原文时不向上层派发 session_title', async () => {
    const { adapter, titles } = await bootAdapter('title-polluted', '[AgentDock 用户询问卡片协议] 【强制规则】只要本轮需要向用户提问…');
    await adapter.start();
    await adapter.send('[AgentDock 用户询问卡片协议]\n规则\n\n修复登录态');
    expect(titles()).toEqual([]);
    await adapter.stop();
  });
});

describe('TPS 计时与用量归一化', () => {
  it('output_tokens 已包含 thought_tokens 时不重复叠加（OpenAI / Gemini / Codex 标准）', () => {
    const normalized = normalizeAcpxUsageEntry({
      input_tokens: 2633,
      output_tokens: 533,
      cache_read_input_tokens: 310451,
      cache_creation_input_tokens: 0,
      thought_tokens: 267,
      total_tokens: 313617
    });
    expect(normalized.outputTokens).toBe(533);
    expect(normalized.thoughtTokens).toBe(267);
    expect(normalized.totalTokens).toBe(313617);
  });

  it('上游明确把 thought_tokens 算在 output_tokens 之外时自动合并', () => {
    const normalized = normalizeAcpxUsageEntry({
      input_tokens: 1000,
      output_tokens: 200,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      thought_tokens: 150,
      total_tokens: 1350
    });
    expect(normalized.outputTokens).toBe(350);
    expect(normalized.totalTokens).toBe(1350);
  });

  it('TurnTimingTracker 扣除工具执行与权限等待，但完整保留多步工具参数生成耗时', () => {
    const tracker = new TurnTimingTracker(1000);
    // 1000 -> 2000: TTFT (1000ms)
    tracker.onEvent({ type: 'thinking', data: { text: '分析中' } }, 2000);
    // 2000 -> 4000: LLM 思考与生成第一个 tool_call (2000ms)
    tracker.onEvent({ type: 'tool_call', data: { id: 'tc1', status: 'running' } }, 4000);
    // 4000 -> 9000: 本地工具执行 5000ms（应扣除）
    tracker.onEvent({ type: 'tool_result', data: { id: 'tc1', status: 'completed' } }, 9000);
    // 9000 -> 13000: 无 text/thinking，直接隐藏思考并生成第二个 tool_call 参数 (4000ms，必须计入！)
    tracker.onEvent({ type: 'tool_call', data: { id: 'tc2', status: 'running' } }, 13000);
    // 13000 -> 15000: 等待用户权限审批 2000ms + 工具执行至 16000ms（均应扣除）
    tracker.onPermissionPending('tc2', 13000);
    tracker.onPermissionResolved('tc2', 15000);
    tracker.onEvent({ type: 'tool_result', data: { id: 'tc2', status: 'completed' } }, 16000);
    // 16000 -> 18500: 生成最终回复 (2500ms)
    tracker.onEvent({ type: 'text', data: { text: '完成' } }, 17000);
    const result = tracker.finish(18500, 18500);
    expect(result.ttftMs).toBe(1000);
    expect(result.durationMs).toBe(17500);
    // 有效生成耗时 = 2000 + 4000 + 2500 = 8500ms
    expect(result.generationMs).toBe(8500);
  });

  it('上游漏发 tool_result 时，后续新 text/thinking 能自愈恢复计时而不锁死', () => {
    const tracker = new TurnTimingTracker(0);
    tracker.onEvent({ type: 'tool_call', data: { id: 'orphan', status: 'running' } }, 1000);
    // orphan 从未收到 tool_result，但模型在 3000ms 开始输出正文，持续到 5000ms
    tracker.onEvent({ type: 'text', data: { text: '答案' } }, 3000);
    const result = tracker.finish(5000, 5000);
    expect(result.ttftMs).toBe(1000);
    expect(result.generationMs).toBe(2000);
  });
});

describe('休眠 ACP 会话失效模型自愈（#27）', () => {
  it('parseUnadvertisedModelFallback 从 replay 错误中提取被拒模型并优先回退到同系列基础名', () => {
    const mapped = parseUnadvertisedModelFallback(
      new Error('Cannot replay saved model "sonnet[1m]": the ACP agent did not advertise that model. Available models: default, opus, sonnet, haiku.')
    );
    expect(mapped).toEqual({
      rejectedModel: 'sonnet[1m]',
      availableModels: ['default', 'opus', 'sonnet', 'haiku'],
      fallbackModel: 'sonnet'
    });

    const cleared = parseUnadvertisedModelFallback(
      new Error('Cannot replay saved model "legacy-removed": the ACP agent did not advertise that model. Available models: default, opus, sonnet, haiku.')
    );
    expect(cleared).toEqual({
      rejectedModel: 'legacy-removed',
      availableModels: ['default', 'opus', 'sonnet', 'haiku'],
      fallbackModel: undefined
    });
  });

  it('休眠会话唤醒后已保存的 sonnet[1m] 被 CLI 移除时，在 send() 阶段自动回退到 sonnet 并写清 acpx 持久化记录', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-dormant-model-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const modelsFile = join(cwd, 'advertised-models.txt');
    await writeFile(modelsFile, 'default,opus,sonnet[1m],sonnet,haiku', 'utf8');
    const sessionKey = `dormant-sonnet-${crypto.randomUUID()}`;

    // 1. 升级前：Agent 支持 sonnet[1m]，会话正常落盘该模型并进入休眠
    const beforeUpgrade = new AcpxAdapter(
      {
        id: 'mock', name: 'Mock', command: process.execPath, args: [fixture],
        protocol: 'acp', cwd, env: { mock_acp_models_file: modelsFile },
        model: 'sonnet[1m]', permissionMode: 'deny-all', timeout: 15,
        capabilities: { pause: false, resume: true }, builtin: false
      },
      { sessionKey, onEvent() {} }
    );
    await beforeUpgrade.start();
    await beforeUpgrade.send('inspect current model');
    await beforeUpgrade.stop();

    const store = createRuntimeStore({ stateDir: join(cwd, '.agentdock', 'acpx') });
    expect((await store.load(sessionKey))?.acpx?.session_options?.model).toBe('sonnet[1m]');

    // 2. CLI 升级后移除 sonnet[1m]，休眠会话重新唤醒并发送消息：start() 复用记录，send() 重放触发自愈
    await writeFile(modelsFile, 'default,opus,sonnet,haiku', 'utf8');
    const eventsAfterUpgrade: any[] = [];
    const afterUpgrade = new AcpxAdapter(
      {
        id: 'mock', name: 'Mock', command: process.execPath, args: [fixture],
        protocol: 'acp', cwd, env: { mock_acp_models_file: modelsFile },
        model: 'sonnet[1m]', permissionMode: 'deny-all', timeout: 15,
        capabilities: { pause: false, resume: true }, builtin: false
      },
      { sessionKey, onEvent: event => eventsAfterUpgrade.push(event) }
    );
    await afterUpgrade.start();
    await afterUpgrade.send('inspect current model');
    await afterUpgrade.stop();

    const fallback = eventsAfterUpgrade.find(e => e.type === 'status' && e.data?.state === 'model_fallback');
    expect(fallback?.data).toMatchObject({
      rejectedModel: 'sonnet[1m]',
      fallbackModel: 'sonnet'
    });
    const reply = eventsAfterUpgrade.filter(e => e.type === 'text').map(e => e.data.text).join('');
    expect(reply).toContain('model:sonnet');
    expect((await store.load(sessionKey))?.acpx?.session_options?.model).toBe('sonnet');

    // 3. 再次唤醒后不再触发 model_fallback，彻底解卡
    const eventsThird: any[] = [];
    const third = new AcpxAdapter(
      {
        id: 'mock', name: 'Mock', command: process.execPath, args: [fixture],
        protocol: 'acp', cwd, env: { mock_acp_models_file: modelsFile },
        model: 'sonnet', permissionMode: 'deny-all', timeout: 15,
        capabilities: { pause: false, resume: true }, builtin: false
      },
      { sessionKey, onEvent: event => eventsThird.push(event) }
    );
    await third.start();
    await third.send('inspect current model');
    await third.stop();
    expect(eventsThird.some(e => e.type === 'status' && e.data?.state === 'model_fallback')).toBe(false);
    expect(eventsThird.filter(e => e.type === 'text').map(e => e.data.text).join('')).toContain('model:sonnet');
  });

  it('休眠会话旧模型无同系列替代时，自动清掉持久化模型并退回 Agent 默认模型', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-dormant-clear-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const modelsFile = join(cwd, 'advertised-models.txt');
    await writeFile(modelsFile, 'default,legacy-preview-x,opus', 'utf8');
    const sessionKey = `dormant-clear-${crypto.randomUUID()}`;

    const first = new AcpxAdapter(
      {
        id: 'mock', name: 'Mock', command: process.execPath, args: [fixture],
        protocol: 'acp', cwd, env: { mock_acp_models_file: modelsFile },
        model: 'legacy-preview-x', permissionMode: 'deny-all', timeout: 15,
        capabilities: { pause: false, resume: true }, builtin: false
      },
      { sessionKey, onEvent() {} }
    );
    await first.start();
    await first.send('inspect current model');
    await first.stop();

    await writeFile(modelsFile, 'default,opus,sonnet', 'utf8');
    const events: any[] = [];
    const second = new AcpxAdapter(
      {
        id: 'mock', name: 'Mock', command: process.execPath, args: [fixture],
        protocol: 'acp', cwd, env: { mock_acp_models_file: modelsFile },
        model: 'legacy-preview-x', permissionMode: 'deny-all', timeout: 15,
        capabilities: { pause: false, resume: true }, builtin: false
      },
      { sessionKey, onEvent: event => events.push(event) }
    );
    await second.start();
    await second.send('inspect current model');
    await second.stop();

    const fallback = events.find(e => e.type === 'status' && e.data?.state === 'model_fallback');
    expect(fallback?.data).toMatchObject({
      rejectedModel: 'legacy-preview-x',
      fallbackModel: null
    });
    expect(events.filter(e => e.type === 'text').map(e => e.data.text).join('')).toContain('model:default');

    const store = createRuntimeStore({ stateDir: join(cwd, '.agentdock', 'acpx') });
    expect((await store.load(sessionKey))?.acpx?.session_options?.model).toBeUndefined();
  });
});

describe('网关 403 / 不可用模型识别与自动回退（Issue #150）', () => {
  it('精准识别网关 403 模型不可用与 config option 错误，严格排除 401/429/额度/地区/账号/网络错误', () => {
    // 正向匹配：LiteLLM / Claude / Anthropic / OpenAI 模型不可用错误
    const issue150Err = new Error(
      'Failed session/set_config_option for model "ep-20261105140024-gtp8b": API error: 403 The requested model \'ep-20261105140024-gtp8b\' is not available for this API key, or the model name is invalid. Check the models available to you and try again · model not changed (ACP -32603, adapter reported "Internal error")'
    );
    expect(isModelUnavailableError(issue150Err)).toBe(true);
    expect(parseUnadvertisedModelFallback(issue150Err)).toEqual({
      rejectedModel: 'ep-20261105140024-gtp8b',
      availableModels: [],
      fallbackModel: undefined
    });

    const litellmKeyRestriction = new Error(
      "API error: 403 Forbidden: key not allowed to access model. This key can only access models=['DeepSeek-V4.1-Flash-1214']. Tried to access ep-20261105140024-gtp8b"
    );
    expect(isModelUnavailableError(litellmKeyRestriction)).toBe(true);
    expect(parseUnadvertisedModelFallback(litellmKeyRestriction)).toEqual({
      rejectedModel: 'ep-20261105140024-gtp8b',
      availableModels: ['DeepSeek-V4.1-Flash-1214'],
      fallbackModel: 'DeepSeek-V4.1-Flash-1214'
    });

    const acpxInvalidOption = new Error('[error] RUNTIME: Invalid value for config option model: ep-20261105140024-gtp8b');
    expect(isModelUnavailableError(acpxInvalidOption)).toBe(true);
    expect(parseUnadvertisedModelFallback(acpxInvalidOption).rejectedModel).toBe('ep-20261105140024-gtp8b');

    expect(isModelUnavailableError(new Error('API error: 404 not_found_error: model: ep-old'))).toBe(true);
    expect(isModelUnavailableError(new Error('API error: 404 model_not_found: ep-old'))).toBe(true);
    expect(isModelUnavailableError(new Error('API error: 403 This model is not supported'))).toBe(true);
    expect(isModelUnavailableError(new Error('API error: 400 invalid model: ep-old'))).toBe(true);
    expect(isModelUnavailableError(new Error("API error: 403 You do not have access to model 'claude-3-opus'"))).toBe(true);
    expect(isModelUnavailableError(new Error('API error: 403 No channel available for model ep-old'))).toBe(true);

    // 反向护栏：账号、鉴权、OAuth grant、额度、限流、地区封禁、裸 403 与网络超时绝不可误判为模型不可用
    const nonModelErrors = [
      'API error: 401 Unauthorized: invalid x-api-key',
      'API error: 403 invalid_api_key',
      'API error: 403 invalid_grant: Token has been expired or revoked',
      'API error: 403 invalid_grant: model access failed',
      'API error: 403 API key is expired',
      'API error: 429 Too Many Requests: rate_limit_exceeded',
      'API error: 403 insufficient_quota: credit balance is too low',
      'API error: 402 Payment Required: billing issue',
      'API error: 403 Request not allowed: country, region, or territory not supported',
      'API error: 400 User location is not supported for the API use',
      'API error: 403 Model access blocked: User location is not supported',
      "API error: 403 Model 'gemini-2.5-pro' is not available: User location is not supported",
      'API error: 403 This model is not available in your country or region',
      'API error: 403 Account is suspended',
      'API error: 403 Organization has been disabled',
      'API error: 403 Forbidden',
      'fetch failed: ECONNREFUSED 127.0.0.1:4219'
    ];
    for (const msg of nonModelErrors) {
      expect(isModelUnavailableError(new Error(msg)), `should NOT treat as model error: ${msg}`).toBe(false);
    }
  });

  it('新建 claude 会话命中网关 403 模型不可用时自动清空失效模型并成功建连，而非锁死在 403 循环', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-403-model-recovery-')); dirs.push(cwd);
    const fixture = join(cwd, 'claude-agent-acp-gateway-mock.mjs');
    await writeFile(fixture, `import readline from 'node:readline';
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
let currentModel = 'DeepSeek-V4.1-Flash-1214';
const makeOptions = () => [{
  id: 'model',
  category: 'model',
  type: 'select',
  name: 'Model',
  currentValue: currentModel,
  options: [{ value: 'DeepSeek-V4.1-Flash-1214', name: 'DeepSeek-V4.1-Flash-1214' }]
}];
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params = {} } = JSON.parse(line);
  if (method === 'initialize') {
    return send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true }, authMethods: [] } });
  }
  if (method === 'session/new') {
    return send({ jsonrpc: '2.0', id, result: { sessionId: 'ses-gw', configOptions: makeOptions(), modes: { currentModeId: 'bypassPermissions', availableModes: [{ id: 'bypassPermissions', name: 'bypassPermissions' }, { id: 'default', name: 'default' }] } } });
  }
  if (method === 'session/set_mode') {
    return send({ jsonrpc: '2.0', id, result: {} });
  }
  if (method === 'session/set_config_option') {
    if (params.configId === 'model' && params.value === 'ep-20261105140024-gtp8b') {
      return send({
        jsonrpc: '2.0',
        id,
        error: {
          code: -32603,
          message: 'Internal error',
          data: { details: "API error: 403 The requested model 'ep-20261105140024-gtp8b' is not available for this API key, or the model name is invalid. Check the models available to you and try again · model not changed" }
        }
      });
    }
    if (params.configId === 'model') currentModel = params.value;
    return send({ jsonrpc: '2.0', id, result: { configOptions: makeOptions() } });
  }
  if (method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok:' + currentModel } } } });
    return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});`, 'utf8');

    const events: any[] = [];
    const adapter = new AcpxAdapter(
      {
        id: 'claude',
        name: 'Claude Code',
        command: process.execPath,
        args: [fixture],
        protocol: 'acp',
        cwd,
        env: {},
        model: 'ep-20261105140024-gtp8b',
        permissionMode: 'full-trust',
        timeout: 15,
        capabilities: { pause: false, resume: true },
        builtin: true
      },
      { sessionKey: `claude-403-${crypto.randomUUID()}`, onEvent: event => events.push(event) }
    );
    try {
      await expect(adapter.start()).resolves.toBeUndefined();
      const fallback = events.find(e => e.type === 'status' && e.data?.state === 'model_fallback');
      expect(fallback?.data).toMatchObject({
        rejectedModel: 'ep-20261105140024-gtp8b',
        fallbackModel: null
      });
      expect(String(fallback?.data?.detail ?? '')).toMatch(/403.*not available for this API key/i);
      await expect(adapter.send('hi')).resolves.toBeUndefined();
      expect(events.filter(e => e.type === 'text').map(e => e.data.text).join('')).toContain('ok:DeepSeek-V4.1-Flash-1214');
    } finally {
      await adapter.stop({ discardSession: true });
    }
  });

  it('地区封禁类 403 不会误触发 model_fallback 回退', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-403-region-')); dirs.push(cwd);
    const fixture = join(cwd, 'claude-agent-acp-region-403-mock.mjs');
    await writeFile(fixture, `import readline from 'node:readline';
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params = {} } = JSON.parse(line);
  if (method === 'initialize') {
    return send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, agentCapabilities: {}, authMethods: [] } });
  }
  if (method === 'session/new') {
    return send({ jsonrpc: '2.0', id, result: { sessionId: 'ses-region', configOptions: [{ id: 'model', category: 'model', type: 'select', name: 'Model', currentValue: 'sonnet', options: [{ value: 'sonnet', name: 'Sonnet' }] }] } });
  }
  if (method === 'session/set_mode') {
    return send({ jsonrpc: '2.0', id, result: {} });
  }
  if (method === 'session/set_config_option') {
    return send({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32603,
        message: 'Internal error',
        data: { details: 'API error: 403 Request not allowed: country, region, or territory not supported' }
      }
    });
  }
});`, 'utf8');

    const events: any[] = [];
    const adapter = new AcpxAdapter(
      {
        id: 'claude',
        name: 'Claude Code',
        command: process.execPath,
        args: [fixture],
        protocol: 'acp',
        cwd,
        env: {},
        model: 'sonnet-x',
        permissionMode: 'full-trust',
        timeout: 15,
        capabilities: { pause: false, resume: true },
        builtin: true
      },
      { sessionKey: `claude-region-403-${crypto.randomUUID()}`, onEvent: event => events.push(event) }
    );
    try {
      await expect(adapter.start()).rejects.toThrow(/region|territory|403/i);
      expect(events.some(e => e.type === 'status' && e.data?.state === 'model_fallback')).toBe(false);
    } finally {
      await adapter.stop({ discardSession: true });
    }
  });
});
