import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AcpModelSwitchError,
  AcpxAdapter,
  computeAgentExternalConfigFingerprint,
  extractCodexModelCatalogPath,
  parseUnadvertisedModelFallback,
  resetGatewayFingerprintCacheForTests,
  resolveModelAgainstAvailable,
  resolveModelSelectionFromConfigOptions
} from './index.js';

const dirs: string[] = [];
afterEach(async () => {
  resetGatewayFingerprintCacheForTests();
  await Promise.all(dirs.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

function gatewayMockAgentScript(): string {
  return `import { readFileSync } from 'node:fs';
import readline from 'node:readline';
const stateFile = process.env.mock_gw_state_file;
const loadState = () => JSON.parse(readFileSync(stateFile, 'utf8'));
// 模拟真实 codex-acp / claude-agent-acp：进程启动时只读一次网关目录与配置。
const bootState = loadState();
let currentModel = bootState.defaultModel || bootState.models[0];
const knownSessions = new Map();
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
const buildConfigOptions = () => [{
  id: 'model',
  category: 'model',
  type: 'select',
  name: 'Model',
  currentValue: currentModel,
  options: bootState.models.map(m => ({ value: m, name: m }))
}];
const buildModes = () => ({
  currentModeId: 'agent',
  availableModes: ['agent', 'read-only', 'agent-full-access'].map(id => ({ id, name: id }))
});
readline.createInterface({ input: process.stdin }).on('line', line => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params = {} } = msg;
  if (method === 'initialize') {
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params.protocolVersion,
        agentCapabilities: { loadSession: true },
        authMethods: []
      }
    });
  }
  if (method === 'session/new') {
    const sid = 'gw-' + bootState.gateway + '-' + process.pid + '-' + Date.now();
    knownSessions.set(sid, { gateway: bootState.gateway });
    return send({ jsonrpc: '2.0', id, result: { sessionId: sid, configOptions: buildConfigOptions(), modes: buildModes() } });
  }
  if (method === 'session/load' || method === 'session/resume') {
    if (bootState.rejectLoadFromOtherGateway && typeof params.sessionId === 'string' && !params.sessionId.startsWith('gw-' + bootState.gateway + '-')) {
      return send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Resource not found: model_provider mismatch for ' + params.sessionId } });
    }
    knownSessions.set(params.sessionId, { gateway: bootState.gateway });
    return send({ jsonrpc: '2.0', id, result: { sessionId: params.sessionId, configOptions: buildConfigOptions(), modes: buildModes() } });
  }
  if (method === 'session/set_mode') {
    return send({ jsonrpc: '2.0', id, result: {} });
  }
  if (method === 'session/set_config_option') {
    if (bootState.queryClosedOnSetConfig) {
      return send({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Session has ended' } });
    }
    if (params.configId === 'model') {
      if (!bootState.models.includes(params.value)) {
        return send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid value for config option model: ' + params.value } });
      }
      currentModel = params.value;
      return send({ jsonrpc: '2.0', id, result: { configOptions: buildConfigOptions() } });
    }
    return send({ jsonrpc: '2.0', id, result: { configOptions: buildConfigOptions() } });
  }
  if (method === 'session/prompt') {
    const text = 'gw=' + bootState.gateway + ';model=' + currentModel + ';sid=' + params.sessionId + ';pid=' + process.pid;
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
  if (id !== undefined) send({ jsonrpc: '2.0', id, result: {} });
});
`;
}

describe('gateway config fingerprint & ACPX model/gateway switch recovery', () => {
  it('extracts model_catalog_json from Codex config.toml and reflects Magpie/Codex/Claude file updates in fingerprint', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentdock-gw-fp-'));
    dirs.push(root);
    const home = join(root, 'home');
    const codexDir = join(home, '.codex');
    const claudeDir = join(home, '.claude');
    const magpieDir = join(home, '.config', 'magpie');
    await mkdir(codexDir, { recursive: true });
    await mkdir(claudeDir, { recursive: true });
    await mkdir(magpieDir, { recursive: true });

    const catalogFile = join(magpieDir, 'codex-models.json');
    await writeFile(catalogFile, JSON.stringify({ models: ['llmbox/gpt-6.1-sol'] }), 'utf8');
    const configToml = `model_provider = "magpie"\nmodel_catalog_json = "${catalogFile}"\n\n[model_providers.magpie]\nbase_url = "http://127.0.0.1:3425/v1"\n`;
    expect(extractCodexModelCatalogPath(configToml)).toBe(catalogFile);
    await writeFile(join(codexDir, 'config.toml'), configToml, 'utf8');
    await writeFile(join(claudeDir, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425' } }), 'utf8');

    const codexAgent = { id: 'codex', command: 'codex', args: [], env: {}, cwd: root };
    const claudeAgent = { id: 'claude', command: 'claude', args: [], env: {}, cwd: root };

    const codexFp1 = await computeAgentExternalConfigFingerprint(codexAgent, { home, env: { HOME: home } });
    const claudeFp1 = await computeAgentExternalConfigFingerprint(claudeAgent, { home, env: { HOME: home } });

    // 更新 Magpie 生成的 model_catalog_json（新增 llmbox/gemini-4-neon）-> Codex 指纹立即变化！
    await writeFile(catalogFile, JSON.stringify({ models: ['llmbox/gpt-6.1-sol', 'llmbox/gemini-4-neon'] }), 'utf8');
    const future = new Date(Date.now() + 2_000);
    await utimes(catalogFile, future, future);
    const codexFp2 = await computeAgentExternalConfigFingerprint(codexAgent, { home, env: { HOME: home } });
    expect(codexFp2).not.toBe(codexFp1);

    // 修改 ~/.claude/settings.json（Magpie 切换 Claude 网关）-> Claude 指纹立即变化！
    await writeFile(join(claudeDir, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9999' } }), 'utf8');
    await utimes(join(claudeDir, 'settings.json'), future, future);
    const claudeFp2 = await computeAgentExternalConfigFingerprint(claudeAgent, { home, env: { HOME: home } });
    expect(claudeFp2).not.toBe(claudeFp1);
  });

  it('recycles stale ACP process and preserves native session when Magpie adds a new model (exact screenshot bug)', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-magpie-new-model-'));
    dirs.push(cwd);
    const script = join(cwd, 'gw-agent.mjs');
    const stateFile = join(cwd, 'gw-state.json');
    await writeFile(script, gatewayMockAgentScript(), 'utf8');
    await writeFile(stateFile, JSON.stringify({
      gateway: 'magpie-v1',
      defaultModel: 'llmbox/gpt-6.1-sol',
      models: ['llmbox/gpt-6.1-sol', 'llmbox/kimi-k3']
    }), 'utf8');

    const events: any[] = [];
    const adapter = new AcpxAdapter({
      id: 'codex',
      name: 'Codex',
      command: process.execPath,
      args: [script],
      protocol: 'acp',
      cwd,
      env: { mock_gw_state_file: stateFile },
      model: 'llmbox/gpt-6.1-sol',
      permissionMode: 'full-trust',
      timeout: 15,
      capabilities: { pause: false, resume: true },
      builtin: false
    }, { sessionKey: `magpie-add-${crypto.randomUUID()}`, onEvent: e => events.push(e) });

    try {
      await adapter.start();
      await adapter.send('turn 1');
      const turn1Text = events.filter(e => e.type === 'text').map(e => e.data.text).join('');
      expect(turn1Text).toContain('model=llmbox/gpt-6.1-sol');
      const originalSid = /sid=([^;]+)/.exec(turn1Text)?.[1];
      expect(originalSid).toBeTruthy();

      // 模拟 Magpie 更新插件/切换网关后新增 llmbox/gemini-4-neon（旧进程仍在运行，不知道新模型）。
      await writeFile(stateFile, JSON.stringify({
        gateway: 'magpie-v1',
        defaultModel: 'llmbox/gpt-6.1-sol',
        models: ['llmbox/gpt-6.1-sol', 'llmbox/kimi-k3', 'llmbox/gemini-4-neon']
      }), 'utf8');

      // 切到 llmbox/gemini-4-neon：旧行为会直接抛 "Cannot apply --model llmbox/gemini-4-neon: the ACP agent did not advertise that model" 并锁死。
      await expect(adapter.setModel('llmbox/gemini-4-neon')).resolves.toBeUndefined();
      expect(adapter.consumeLastModelSwitchOutcome()).toBe('recycled');
      expect(adapter.agent.model).toBe('llmbox/gemini-4-neon');
      const advertisedIds = adapter.getConfigOptions()?.find(o => o.id === 'model')?.options?.map((o: any) => o.value);
      expect(advertisedIds).toContain('llmbox/gemini-4-neon');

      events.length = 0;
      await adapter.send('turn 2');
      const turn2Text = events.filter(e => e.type === 'text').map(e => e.data.text).join('');
      expect(turn2Text).toContain('model=llmbox/gemini-4-neon');
      // 阶段 2 回收进程并完整保留原原生会话 ID（零上下文损失）。
      expect(turn2Text).toContain(`sid=${originalSid}`);
    } finally {
      await adapter.stop({ discardSession: true });
    }
  });

  it('cleanly rebuilds native provider session (stage 3) when cross-gateway session/load is incompatible', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-cross-gw-rebuild-'));
    dirs.push(cwd);
    const script = join(cwd, 'gw-agent.mjs');
    const stateFile = join(cwd, 'gw-state.json');
    await writeFile(script, gatewayMockAgentScript(), 'utf8');
    await writeFile(stateFile, JSON.stringify({
      gateway: 'official',
      defaultModel: 'gpt-5.4',
      models: ['gpt-5.4', 'gpt-5.3']
    }), 'utf8');

    const events: any[] = [];
    const adapter = new AcpxAdapter({
      id: 'codex',
      name: 'Codex',
      command: process.execPath,
      args: [script],
      protocol: 'acp',
      cwd,
      env: { mock_gw_state_file: stateFile },
      model: 'gpt-5.4',
      permissionMode: 'full-trust',
      timeout: 15,
      capabilities: { pause: false, resume: true },
      builtin: false
    }, { sessionKey: `cross-gw-${crypto.randomUUID()}`, onEvent: e => events.push(e) });

    try {
      await adapter.start();
      await adapter.send('turn 1 on official');
      const turn1Text = events.filter(e => e.type === 'text').map(e => e.data.text).join('');
      expect(turn1Text).toContain('gw=official;model=gpt-5.4');

      // 切换到 Magpie 网关（且新网关拒绝恢复旧官方 thread）。
      await writeFile(stateFile, JSON.stringify({
        gateway: 'magpie',
        defaultModel: 'llmbox/gemini-4-neon',
        models: ['llmbox/gemini-4-neon', 'llmbox/glm-5.3'],
        rejectLoadFromOtherGateway: true
      }), 'utf8');

      await expect(adapter.setModel('llmbox/gemini-4-neon')).resolves.toBeUndefined();
      expect(adapter.consumeLastModelSwitchOutcome()).toBe('rebuilt');
      expect(adapter.agent.model).toBe('llmbox/gemini-4-neon');

      events.length = 0;
      await adapter.send('turn 2 on magpie');
      const turn2Text = events.filter(e => e.type === 'text').map(e => e.data.text).join('');
      expect(turn2Text).toContain('gw=magpie;model=llmbox/gemini-4-neon');
    } finally {
      await adapter.stop({ discardSession: true });
    }
  });

  it('recovers when Claude ACP rejects setConfigOption with "Session has ended" (queryClosed husk)', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-claude-query-closed-'));
    dirs.push(cwd);
    const script = join(cwd, 'gw-agent.mjs');
    const stateFile = join(cwd, 'gw-state.json');
    await writeFile(script, gatewayMockAgentScript(), 'utf8');
    await writeFile(stateFile, JSON.stringify({
      gateway: 'claude-gw-a',
      defaultModel: 'opus',
      models: ['default', 'opus', 'sonnet'],
      queryClosedOnSetConfig: true
    }), 'utf8');

    const events: any[] = [];
    const adapter = new AcpxAdapter({
      id: 'claude',
      name: 'Claude',
      command: process.execPath,
      args: [script],
      protocol: 'acp',
      cwd,
      env: { mock_gw_state_file: stateFile },
      model: 'opus',
      permissionMode: 'full-trust',
      timeout: 15,
      capabilities: { pause: false, resume: true },
      builtin: false
    }, { sessionKey: `claude-closed-${crypto.randomUUID()}`, onEvent: e => events.push(e) });

    try {
      await adapter.start();
      // 新拉起的进程恢复正常，但旧进程处于 queryClosed 状态。
      await writeFile(stateFile, JSON.stringify({
        gateway: 'claude-gw-b',
        defaultModel: 'sonnet',
        models: ['default', 'sonnet', 'haiku'],
        queryClosedOnSetConfig: false
      }), 'utf8');

      await expect(adapter.setModel('sonnet')).resolves.toBeUndefined();
      expect(['recycled', 'rebuilt']).toContain(adapter.consumeLastModelSwitchOutcome());
      events.length = 0;
      await adapter.send('after claude switch');
      expect(events.filter(e => e.type === 'text').map(e => e.data.text).join('')).toContain('gw=claude-gw-b;model=sonnet');
    } finally {
      await adapter.stop({ discardSession: true });
    }
  });

  it('throws AcpModelSwitchError with refreshed configOptions when target model truly does not exist on the new gateway, without bricking the session', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-stale-dropdown-'));
    dirs.push(cwd);
    const script = join(cwd, 'gw-agent.mjs');
    const stateFile = join(cwd, 'gw-state.json');
    const magpieDir = join(cwd, '.config', 'magpie');
    const appliedFile = join(magpieDir, 'applied.json');
    await mkdir(magpieDir, { recursive: true });
    await writeFile(script, gatewayMockAgentScript(), 'utf8');
    await writeFile(stateFile, JSON.stringify({
      gateway: 'gw-a',
      defaultModel: 'gw-a/model-1',
      models: ['gw-a/model-1', 'gw-a/model-2']
    }), 'utf8');
    await writeFile(appliedFile, JSON.stringify({ gateway: 'gw-a' }), 'utf8');

    const events: any[] = [];
    const adapter = new AcpxAdapter({
      id: 'codex',
      name: 'Codex',
      command: process.execPath,
      args: [script],
      protocol: 'acp',
      cwd,
      env: { HOME: cwd, mock_gw_state_file: stateFile },
      model: 'gw-a/model-1',
      permissionMode: 'full-trust',
      timeout: 15,
      capabilities: { pause: false, resume: true },
      builtin: false
    }, { sessionKey: `stale-dd-${crypto.randomUUID()}`, onEvent: e => events.push(e) });

    try {
      await adapter.start();
      // 模拟 Magpie 切到 gw-b：外部网关配置文件变更，旧下拉里的 gw-a/model-2 在新网关已不存在。
      await writeFile(stateFile, JSON.stringify({
        gateway: 'gw-b',
        defaultModel: 'gw-b/model-x',
        models: ['gw-b/model-x', 'gw-b/model-y']
      }), 'utf8');
      await writeFile(appliedFile, JSON.stringify({ gateway: 'gw-b', switchedAt: Date.now() }), 'utf8');
      const future = new Date(Date.now() + 2_000);
      await utimes(appliedFile, future, future);

      let thrown: unknown;
      try {
        await adapter.setModel('gw-a/model-2');
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(AcpModelSwitchError);
      const switchErr = thrown as AcpModelSwitchError;
      expect(switchErr.availableModels).toEqual(['gw-b/model-x', 'gw-b/model-y']);
      const refreshedOptionValues = switchErr.configOptions?.find(o => o.id === 'model')?.options?.map((o: any) => o.value);
      expect(refreshedOptionValues).toEqual(['gw-b/model-x', 'gw-b/model-y']);

      // 会话未被锁死：紧接着切到新网关的有效模型并发送消息立即成功！
      await expect(adapter.setModel('gw-b/model-y')).resolves.toBeUndefined();
      events.length = 0;
      await adapter.send('hello on gw-b');
      expect(events.filter(e => e.type === 'text').map(e => e.data.text).join('')).toContain('gw=gw-b;model=gw-b/model-y');
    } finally {
      await adapter.stop({ discardSession: true });
    }
  });

  it('recovers an existing dormant Codex session when its old model disappeared after gateway switch during start()', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-codex-dormant-gw-'));
    dirs.push(cwd);
    const script = join(cwd, 'gw-agent.mjs');
    const stateFile = join(cwd, 'gw-state.json');
    await writeFile(script, gatewayMockAgentScript(), 'utf8');
    await writeFile(stateFile, JSON.stringify({
      gateway: 'gw-old',
      defaultModel: 'old/model-a',
      models: ['old/model-a']
    }), 'utf8');

    const sessionKey = `codex-dormant-${crypto.randomUUID()}`;
    const baseAgent = {
      id: 'codex',
      name: 'Codex',
      command: process.execPath,
      args: [script],
      protocol: 'acp' as const,
      cwd,
      env: { mock_gw_state_file: stateFile },
      model: 'old/model-a',
      permissionMode: 'full-trust' as const,
      timeout: 15,
      capabilities: { pause: false, resume: true },
      builtin: false
    };

    const first = new AcpxAdapter({ ...baseAgent }, { sessionKey, onEvent() {} });
    await first.start();
    await first.send('first turn');
    await first.stop();

    // 网关切换，old/model-a 消失，且拒绝旧 thread 恢复。
    await writeFile(stateFile, JSON.stringify({
      gateway: 'gw-new',
      defaultModel: 'new/model-b',
      models: ['new/model-b'],
      rejectLoadFromOtherGateway: true
    }), 'utf8');

    const events: any[] = [];
    const second = new AcpxAdapter({ ...baseAgent }, { sessionKey, onEvent: e => events.push(e) });
    try {
      await expect(second.start()).resolves.toBeUndefined();
      expect(events.some(e => e.type === 'status' && e.data?.state === 'model_fallback')).toBe(true);
      await second.send('after gateway change');
      expect(events.filter(e => e.type === 'text').map(e => e.data.text).join('')).toContain('gw=gw-new;model=new/model-b');
    } finally {
      await second.stop({ discardSession: true });
    }
  });

  it('tracks OMP models.yml and config.yml in external config fingerprint for omp and custom-id omp commands (#112)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentdock-omp-fp-'));
    dirs.push(root);
    const home = join(root, 'home');
    const ompAgentDir = join(home, '.omp', 'agent');
    await mkdir(ompAgentDir, { recursive: true });
    const configYml = join(ompAgentDir, 'config.yml');
    const modelsYml = join(ompAgentDir, 'models.yml');
    const modelsDb = join(ompAgentDir, 'models.db');
    await writeFile(configYml, 'modelRoles:\n  default: anthropic/claude-sonnet-4-5\n', 'utf8');
    await writeFile(modelsYml, 'providers: {}\n', 'utf8');
    await writeFile(modelsDb, 'sqlite-v1', 'utf8');

    const ompAgent = { id: 'omp', command: 'omp', args: [], env: {}, cwd: root };
    const customOmpAgent = { id: 'my-pi', command: '/opt/bin/omp', args: [], env: {}, cwd: root };

    const fp1 = await computeAgentExternalConfigFingerprint(ompAgent, { home, env: { HOME: home } });
    const customFp1 = await computeAgentExternalConfigFingerprint(customOmpAgent, { home, env: { HOME: home } });

    // 修改 models.yml 后指纹立即失效。
    await writeFile(modelsYml, 'providers:\n  magpie: {}\n', 'utf8');
    const t1 = new Date(Date.now() + 2_000);
    await utimes(modelsYml, t1, t1);
    const fp2 = await computeAgentExternalConfigFingerprint(ompAgent, { home, env: { HOME: home } });
    const customFp2 = await computeAgentExternalConfigFingerprint(customOmpAgent, { home, env: { HOME: home } });
    expect(fp2).not.toBe(fp1);
    expect(customFp2).not.toBe(customFp1);

    // 仅触碰 SQLite models.db（如只读 `omp models --json` 触发 WAL checkpoint）不得误伤缓存指纹。
    await writeFile(modelsDb, 'sqlite-v2-wal-checkpoint', 'utf8');
    const t2 = new Date(Date.now() + 4_000);
    await utimes(modelsDb, t2, t2);
    const fp3 = await computeAgentExternalConfigFingerprint(ompAgent, { home, env: { HOME: home } });
    expect(fp3).toBe(fp2);
  });

  it('resolves effort-suffixed and non-4 model aliases generically without splitting exact advertised IDs', () => {
    const configOptions = [
      {
        id: 'model',
        category: 'model',
        type: 'select',
        currentValue: 'gemini-4-neon',
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
          { value: 'gemini-helium', name: 'Gemini Helium' },
          { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
          { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
          { value: 'gpt-5.3-codex-high', name: 'Codex 5.3 High' }
        ]
      },
      {
        id: 'thought_level',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'Extra' }
        ]
      }
    ];

    // 精确命中的模型（即使自带 -high / -neon 后缀）绝不被误拆
    expect(resolveModelSelectionFromConfigOptions('gemini-helium', configOptions)).toEqual({ model: 'gemini-helium', normalized: false });
    expect(resolveModelSelectionFromConfigOptions('gemini-pro-orchestrator-neon', configOptions)).toEqual({ model: 'gemini-pro-orchestrator-neon', normalized: false });
    expect(resolveModelSelectionFromConfigOptions('gpt-5.3-codex-high', configOptions)).toEqual({ model: 'gpt-5.3-codex-high', normalized: false });

    // 无 -4- 命名与带思考深度后缀的模型 ID（如 agy models 吐出的 gemini-helium-xhigh / claude-opus-5-5-low）自动归一化
    expect(resolveModelSelectionFromConfigOptions('gemini-helium-xhigh', configOptions)).toEqual({
      model: 'gemini-helium',
      reasoningEffort: 'xhigh',
      normalized: true
    });
    expect(resolveModelSelectionFromConfigOptions('gemini-helium-high', configOptions)).toEqual({
      model: 'gemini-helium',
      reasoningEffort: 'high',
      normalized: true
    });
    expect(resolveModelSelectionFromConfigOptions('claude-opus-5-5-low', configOptions)).toEqual({
      model: 'claude-opus-5-5',
      reasoningEffort: 'low',
      normalized: true
    });
    expect(resolveModelSelectionFromConfigOptions('gemini-helium[effort=medium]', configOptions)).toEqual({
      model: 'gemini-helium',
      reasoningEffort: 'medium',
      normalized: true
    });
    expect(resolveModelAgainstAvailable('gemini-lithium:max', ['gemini-lithium'], ['low', 'max'])).toEqual({
      model: 'gemini-lithium',
      reasoningEffort: 'max',
      normalized: true
    });

    // parseUnadvertisedModelFallback 也应从错误文本提取规范基础模型与思考深度
    const parsed = parseUnadvertisedModelFallback(
      new Error('Cannot apply --model "gemini-helium-xhigh": the ACP agent did not advertise that model. Available models: gemini-4-neon, gemini-helium, gemini-4-hydrogen.'),
      'gemini-helium-xhigh'
    );
    expect(parsed).toEqual({
      rejectedModel: 'gemini-helium-xhigh',
      availableModels: ['gemini-4-neon', 'gemini-helium', 'gemini-4-hydrogen'],
      fallbackModel: 'gemini-helium',
      extractedReasoningEffort: 'xhigh'
    });
  });

  it('switches to newly rolled-out gemini-helium and effort-suffixed aliases cleanly on Antigravity-style ACP (stage 1 + stage 2 recycle + effort clamp)', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-agy-helium-'));
    dirs.push(cwd);
    const script = join(cwd, 'agy-mock.mjs');
    const stateFile = join(cwd, 'agy-state.json');

    await writeFile(script, `import { readFileSync } from 'node:fs';
import readline from 'node:readline';
const stateFile = process.env.mock_agy_state_file;
const bootState = JSON.parse(readFileSync(stateFile, 'utf8'));
let currentModel = bootState.defaultModel || 'gemini-4-neon';
let currentThought = 'high';
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
const effortsFor = model => {
  if (model === 'gemini-4-carbon') return ['low', 'medium', 'high'];
  if (model.startsWith('gemini-pro-orchestrator')) return [];
  return ['low', 'medium', 'high', 'xhigh'];
};
const buildConfigOptions = () => {
  const efforts = effortsFor(currentModel);
  if (efforts.length && !efforts.includes(currentThought)) currentThought = efforts[efforts.length - 1];
  return [
    {
      id: 'model',
      category: 'model',
      type: 'select',
      name: 'Model',
      currentValue: currentModel,
      options: bootState.models.map(m => ({ value: m.id, name: m.name }))
    },
    ...(efforts.length ? [{
      id: 'thought_level',
      category: 'thought_level',
      type: 'select',
      name: 'Thinking Level',
      currentValue: currentThought,
      options: efforts.map(v => ({ value: v, name: v }))
    }] : [])
  ];
};
readline.createInterface({ input: process.stdin }).on('line', line => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params = {} } = msg;
  if (method === 'initialize') {
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params.protocolVersion,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, load: {} } },
        authMethods: []
      }
    });
  }
  if (method === 'session/new') {
    const sid = 'agy-' + process.pid + '-' + Date.now();
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: sid,
        models: {
          currentModelId: currentModel + '-' + currentThought,
          availableModels: bootState.models.flatMap(m => (effortsFor(m.id).length ? effortsFor(m.id).map(e => ({ modelId: m.id + '-' + e, name: m.name + ' (' + e + ')' })) : [{ modelId: m.id, name: m.name }]))
        },
        configOptions: buildConfigOptions()
      }
    });
  }
  if (method === 'session/resume' || method === 'session/load') {
    return send({ jsonrpc: '2.0', id, result: { sessionId: params.sessionId, configOptions: buildConfigOptions() } });
  }
  if (method === 'session/set_config_option') {
    if (params.configId === 'model') {
      if (!bootState.models.some(m => m.id === params.value)) {
        return send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid value for config option model: ' + params.value } });
      }
      currentModel = params.value;
      return send({ jsonrpc: '2.0', id, result: { configOptions: buildConfigOptions() } });
    }
    if (params.configId === 'thought_level') {
      currentThought = params.value;
      return send({ jsonrpc: '2.0', id, result: { configOptions: buildConfigOptions() } });
    }
    return send({ jsonrpc: '2.0', id, result: { configOptions: buildConfigOptions() } });
  }
  if (method === 'session/prompt') {
    const text = 'model=' + currentModel + ';thought=' + currentThought + ';sid=' + params.sessionId;
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
  if (id !== undefined) send({ jsonrpc: '2.0', id, result: {} });
});
`, 'utf8');

    // 1. 初始进程启动于 gemini-helium 推送前（目录里还没有 gemini-helium）
    await writeFile(stateFile, JSON.stringify({
      defaultModel: 'gemini-4-neon',
      models: [
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }
      ]
    }), 'utf8');

    const events: any[] = [];
    const adapter = new AcpxAdapter({
      id: 'antigravity',
      name: 'Google Antigravity',
      command: process.execPath,
      args: [script],
      protocol: 'acp',
      cwd,
      env: { mock_agy_state_file: stateFile },
      model: 'gemini-4-neon',
      permissionMode: 'full-trust',
      timeout: 15,
      capabilities: { pause: false, resume: true },
      builtin: true
    }, { sessionKey: `agy-helium-${crypto.randomUUID()}`, onEvent: e => events.push(e) });

    try {
      await adapter.start();
      await adapter.send('turn 1');
      const turn1 = events.filter(e => e.type === 'text').map(e => e.data.text).join('');
      const sid1 = /sid=([^;]+)/.exec(turn1)?.[1];
      expect(turn1).toContain('model=gemini-4-neon');

      // 2. 服务端推送新模型 gemini-helium（无 -4-）
      await writeFile(stateFile, JSON.stringify({
        defaultModel: 'gemini-4-neon',
        models: [
          { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
          { id: 'gemini-helium', name: 'Gemini Helium' }
        ]
      }), 'utf8');

      // 切到带 effort 后缀的 gemini-helium-xhigh：旧进程不认识 -> 阶段 2 回收重启并保留原 session -> 自动归一化到 gemini-helium + xhigh
      await expect(adapter.setModel('gemini-helium-xhigh')).resolves.toBeUndefined();
      expect(adapter.consumeLastModelSwitchOutcome()).toBe('recycled');
      expect(adapter.getCurrentModel()).toBe('gemini-helium');
      expect(adapter.getCurrentReasoningEffort()).toBe('xhigh');

      events.length = 0;
      await adapter.send('turn 2');
      const turn2 = events.filter(e => e.type === 'text').map(e => e.data.text).join('');
      expect(turn2).toContain('model=gemini-helium;thought=xhigh');
      expect(turn2).toContain(`sid=${sid1}`);

      // 3. 原地热切到 gemini-4-carbon（仅支持 low|medium|high）-> reasoningEffort 自动收敛到 high
      await expect(adapter.setModel('gemini-4-carbon')).resolves.toBeUndefined();
      expect(adapter.consumeLastModelSwitchOutcome()).toBe('switched');
      expect(adapter.getCurrentModel()).toBe('gemini-4-carbon');
      expect(adapter.getCurrentReasoningEffort()).toBe('high');

      // 4. 再热切回 gemini-helium（不带后缀）
      await expect(adapter.setModel('gemini-helium')).resolves.toBeUndefined();
      expect(adapter.consumeLastModelSwitchOutcome()).toBe('switched');
      expect(adapter.getCurrentModel()).toBe('gemini-helium');
    } finally {
      await adapter.stop({ discardSession: true });
    }
  });

  it('resolves dsh-acp opaque model IDs safely without fabricating arrays for non-dsh slash models', async () => {
    const DSH_FLASH = '["magpie","workbuddy/deepseek-v4.1-flash"]';
    const DSH_GLM = '["magpie","workbuddy/glm-5.4"]';
    const dshConfigOptions = [
      {
        id: 'model',
        category: 'model',
        type: 'select',
        currentValue: DSH_FLASH,
        options: [
          { value: DSH_FLASH, name: 'DeepSeek V4.1 Flash · WorkBuddy' },
          { value: DSH_GLM, name: 'GLM-5.4' }
        ]
      }
    ];

    // 1. 原始 wire 值、解码可读 ID、唯一无 provider 后缀均对齐到真实 wire 值
    expect(resolveModelSelectionFromConfigOptions(DSH_FLASH, dshConfigOptions)).toEqual({
      model: DSH_FLASH,
      normalized: false
    });
    expect(resolveModelSelectionFromConfigOptions('magpie/workbuddy/glm-5.4', dshConfigOptions)).toEqual({
      model: DSH_GLM,
      normalized: true
    });
    expect(resolveModelSelectionFromConfigOptions('workbuddy/glm-5.4', dshConfigOptions)).toEqual({
      model: DSH_GLM,
      normalized: true
    });
    // 未在通告目录内的含 `/` 模型绝不能被凭空编码成 JSON 数组
    expect(resolveModelSelectionFromConfigOptions('openai/gpt-5.4', dshConfigOptions)).toBeUndefined();

    // 2. 非 dsh 目录中的普通含 `/` 模型不受 opaque 规则影响
    const nonDshModels = ['openai/gpt-5.4', 'anthropic/claude-opus-4-6'];
    expect(resolveModelAgainstAvailable('openai/gpt-5.4', nonDshModels)).toEqual({
      model: 'openai/gpt-5.4',
      normalized: false
    });
    expect(resolveModelAgainstAvailable('gpt-5.4', nonDshModels)).toBeUndefined();

    // 3. parseUnadvertisedModelFallback 完整解析含逗号和版本号点号的 opaque Available models 列表
    const fallback = parseUnadvertisedModelFallback(
      new Error(
        `Cannot apply --model "magpie/workbuddy/deepseek-v4.1-flash": the ACP agent did not advertise that model. Available models: ${DSH_FLASH}, ${DSH_GLM}.`
      ),
      'magpie/workbuddy/deepseek-v4.1-flash'
    );
    expect(fallback).toEqual({
      rejectedModel: 'magpie/workbuddy/deepseek-v4.1-flash',
      availableModels: [DSH_FLASH, DSH_GLM],
      fallbackModel: DSH_FLASH
    });

    // 4. 端到端 mock dsh-acp：无论传入 wire 值还是可读 ID，写回 ACP set_config_option 的一律是原始 wire 值
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-dsh-opaque-'));
    dirs.push(cwd);
    const script = join(cwd, 'dsh-mock.mjs');
    await writeFile(script, `import readline from 'node:readline';
const FLASH = ${JSON.stringify(DSH_FLASH)};
const GLM = ${JSON.stringify(DSH_GLM)};
let currentModel = FLASH;
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
const options = () => [{
  id: 'model',
  category: 'model',
  type: 'select',
  currentValue: currentModel,
  options: [
    { value: FLASH, name: 'DeepSeek V4.1 Flash · WorkBuddy' },
    { value: GLM, name: 'GLM-5.4' }
  ]
}];
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params = {} } = JSON.parse(line);
  if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true }, authMethods: [] } });
  if (method === 'session/new' || method === 'session/load') return send({ jsonrpc: '2.0', id, result: { sessionId: params.sessionId || 'dsh-s1', configOptions: options() } });
  if (method === 'session/set_config_option') {
    if (params.configId === 'model' && (params.value === FLASH || params.value === GLM)) {
      currentModel = params.value;
      return send({ jsonrpc: '2.0', id, result: { configOptions: options() } });
    }
    return send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid value for config option model: ' + params.value } });
  }
});`);
    const adapter = new AcpxAdapter({
      id: 'dsh',
      name: 'DeepSeek Harness',
      command: process.execPath,
      args: [script],
      protocol: 'acp',
      cwd,
      env: {},
      model: DSH_FLASH,
      permissionMode: 'deny-all',
      timeout: 10,
      capabilities: { pause: false, resume: true },
      builtin: false
    }, { sessionKey: `dsh-opaque-${crypto.randomUUID()}`, onEvent() {} });

    try {
      await adapter.start();
      // 用户输入可读 ID 时，底层仍向 dsh-acp 发送精确的原始 wire JSON 数组并持久化原值
      await expect(adapter.setModel('magpie/workbuddy/glm-5.4')).resolves.toBeUndefined();
      expect(adapter.getCurrentModel()).toBe(DSH_GLM);
      // 切回原始 wire 值也直接命中
      await expect(adapter.setModel(DSH_FLASH)).resolves.toBeUndefined();
      expect(adapter.getCurrentModel()).toBe(DSH_FLASH);
    } finally {
      await adapter.stop({ discardSession: true });
    }
  });
});
