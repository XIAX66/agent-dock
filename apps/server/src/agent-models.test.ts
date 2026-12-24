import { readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createAcpRuntime, createAgentRegistry, createRuntimeStore, type AcpRuntime } from 'acpx/runtime';
import {
  ACP_MODEL_NEGATIVE_CACHE_TTL_MS,
  agentModelsCacheKey,
  agentModelProbeWarning,
  AgentModelProbeTimeoutError,
  discoverAgentModels,
  extractOmpConfigDefaults,
  getCachedAgentModels,
  getVerifiedCachedAgentModelIds,
  modelsFromAcpStatus,
  modelsFromConfigOptions,
  parseAntigravityModelsOutput,
  parseCursorModelsOutput,
  parseOmpModelsOutput,
  probeModelsThroughAcpRuntime,
  resetAgentModelsProbeStateForTests,
  resolveCursorCliInvocations,
  seedAgentModelsCache
} from './agent-models.js';

const probeInput = { sessionKey: 'probe', agent: 'codex', mode: 'oneshot' as const };
const handle = { sessionKey: 'probe', backend: 'acpx', runtimeSessionName: 'probe', acpxRecordId: 'probe-record' };

function runtime(overrides: Partial<AcpRuntime>): AcpRuntime {
  return {
    ensureSession: vi.fn(async () => handle),
    startTurn: vi.fn(),
    runTurn: vi.fn(),
    cancel: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    ...overrides
  } as AcpRuntime;
}

describe('ACP-first Agent model discovery', () => {
  it('uses Agent-advertised model identifiers and display names', () => {
    expect(modelsFromAcpStatus({
      models: { currentModelId: 'model-a', availableModelIds: ['model-a', 'model-b'] },
      details: { configOptions: [
        { id: 'model', category: 'model', options: [{ value: 'model-a', name: 'Model A' }, { value: 'model-b', name: 'Model B' }] },
        { id: 'effort', category: 'thought_level', currentValue: 'medium', options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }] }
      ] }
    })).toEqual({ models: [{ id: 'model-a', name: 'Model A' }, { id: 'model-b', name: 'Model B' }], defaultModel: 'model-a', reasoningEfforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }], defaultReasoningEffort: 'medium', source: 'acp' });
  });

  it('deduplicates aliased model ids and keeps the first advertised name', () => {
    // Agent 可能为同一个 model id 上报多个别名（如 "…o50[1M]" 与 "…o48"，value 均为 …o50）。
    // 重复 id 会让下拉出现同值多行：React key 冲突，且回填标签解析成第一条，
    // 表现为「选了 A 显示成 B」。这里在数据边界收敛。
    expect(modelsFromAcpStatus({
      models: { currentModelId: 'hub/o50', availableModelIds: ['hub/o50', 'hub/o50', 'hub/other'] },
      details: { configOptions: [
        { id: 'model', category: 'model', options: [
          { value: 'hub/o50', name: 'hub/o50[1M]' },
          { value: 'hub/o50', name: 'hub/o48' },
          { value: 'hub/other', name: 'Other' }
        ] }
      ] }
    })).toEqual({
      models: [{ id: 'hub/o50', name: 'hub/o50[1M]' }, { id: 'hub/other', name: 'Other' }],
      defaultModel: 'hub/o50', reasoningEfforts: [], source: 'acp'
    });
  });

  it('bounds a stalled ensureSession instead of leaving the HTTP request pending', async () => {
    const close = vi.fn(async () => undefined);
    const target = runtime({ ensureSession: vi.fn(() => new Promise(() => undefined)), close });
    await expect(probeModelsThroughAcpRuntime(target, probeInput, 10)).rejects.toEqual(expect.objectContaining<Partial<AgentModelProbeTimeoutError>>({ name: 'AgentModelProbeTimeoutError', phase: 'ensureSession' }));
    expect(close).not.toHaveBeenCalled();
  });

  it('closes the probe child when getStatus stalls', async () => {
    const close = vi.fn(async () => undefined);
    const target = runtime({ getStatus: vi.fn(() => new Promise(() => undefined)), close });
    await expect(probeModelsThroughAcpRuntime(target, probeInput, 10)).rejects.toEqual(expect.objectContaining<Partial<AgentModelProbeTimeoutError>>({ phase: 'getStatus' }));
    expect(close).toHaveBeenCalledWith({ handle, reason: 'AgentDock model discovery', discardPersistentState: true });
  });

  it('bounds close cleanup and still returns the model fallback', async () => {
    const target = runtime({
      getStatus: vi.fn(async () => ({ models: { currentModelId: 'codex', availableModelIds: ['codex'] } })),
      close: vi.fn(() => new Promise(() => undefined))
    });
    await expect(probeModelsThroughAcpRuntime(target, probeInput, 10)).resolves.toMatchObject({ defaultModel: 'codex', source: 'acp' });
  });

  it('keeps the local acpx patch limited to the hunks upstream has not absorbed yet', () => {
    const patch = readFileSync(new URL('../../../patches/acpx@0.20.0.patch', import.meta.url), 'utf8');
    const buildScript = readFileSync(new URL('../scripts/build.mjs', import.meta.url), 'utf8');
    // Codex 的 app-server 释放 session writer 需要时间，stdin 关闭后的宽限期必须放宽到 4s。
    expect(patch).toContain('basenameToken(arg) === "codex-acp.mjs"');
    // ACP agent 恢复历史后不一定会恢复内存里的 mode，加载出来的 session 也要重放选中的 mode。
    expect(patch).toContain('desiredModeId: params.desiredModeId,');
    // 上游 0.17.1 起给 client.start() 加了超时，但紧随其后的 session/new、session/load 仍然裸奔：
    // agent 初始化完再卡住时 ensureSession 会永远挂着，所以这一段还得自己补。
    expect(patch).toContain('withTimeout(createOrLoadRuntimeSession(client, input.resumeSessionId, cwd), this.options.timeoutMs)');
    expect(buildScript).toContain("fileURLToPath(import.meta.resolve('acpx/runtime'))");
  });

  it('relies on upstream acpx to bound client.start(), so no patch is needed for it', () => {
    const acpxRuntime = readFileSync(join(dirname(createRequire(import.meta.url).resolve('acpx/package.json')), 'dist/runtime.js'), 'utf8');
    // 上游一旦回退，我们要立刻发现，否则 agent 完全起不来时又会挂到 agent.timeout 才失败。
    expect(acpxRuntime).toMatch(/await withTimeout\(\s*[\w.]*client\.start\(\), this\.options\.timeoutMs\s*\)/);
  });
});

it('explains incompatible configuration without exposing raw configuration values', () => {
  expect(agentModelProbeWarning({ data: 'failed to load configuration: secret/value invalid type' })).toBe('Agent 配置加载失败，请检查配置格式与 CLI 版本是否兼容后重新读取。');
});

it('closes a late session after the outer probe deadline', async () => {
  let resolve!: (value: typeof handle) => void;
  const target = runtime({ ensureSession: vi.fn(() => new Promise(done => { resolve = done; })) });
  await expect(probeModelsThroughAcpRuntime(target, probeInput, 10)).rejects.toBeInstanceOf(AgentModelProbeTimeoutError);
  resolve(handle);
  await vi.waitFor(() => expect(target.close).toHaveBeenCalledWith({ handle, reason: 'AgentDock model discovery', discardPersistentState: true }));
});

it('isolates model caches by environment, working directory and configured default', () => {
  const agent = { id: 'codex', command: 'node', args: ['adapter'], env: { token: 'secret', profile: 'a' }, cwd: '/a', timeout: 30, permissionMode: 'ask' } as any;
  const key = agentModelsCacheKey(agent);
  expect(key).not.toContain('secret');
  expect(agentModelsCacheKey({ ...agent, env: { profile: 'a', token: 'secret' } })).toBe(key);
  expect(agentModelsCacheKey({ ...agent, env: { token: 'different' } })).not.toBe(key);
  expect(agentModelsCacheKey({ ...agent, cwd: '/b' })).not.toBe(key);
  expect(agentModelsCacheKey({ ...agent, model: 'other' })).not.toBe(key);
});

it('terminates a real ACP child that stalls after initialization in session/new', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'agentdock-stalled-probe-'));
  const fixture = join(cwd, 'stall.mjs'); const pidFile = join(cwd, 'pid');
  await writeFile(fixture, `import readline from 'node:readline';
import { writeFileSync } from 'node:fs';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => { const m=JSON.parse(line);
if(m.method === 'initialize') process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{protocolVersion:m.params.protocolVersion,agentCapabilities:{},authMethods:[]}})+'\\n');
if(m.method === 'session/new') writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
});`);
  const target = createAcpRuntime({ cwd, timeoutMs: 1000, sessionStore: createRuntimeStore({ stateDir: join(cwd, 'state') }), agentRegistry: createAgentRegistry({ overrides: { mock: [process.execPath, fixture] } }) });
  let pid: number | undefined;
  try {
    await expect(target.ensureSession({ sessionKey: 'stall', agent: 'mock', cwd, mode: 'oneshot' })).rejects.toThrow();
    pid = Number(await readFile(pidFile, 'utf8'));
    await vi.waitFor(() => expect(() => process.kill(pid!, 0)).toThrow(), { timeout: 3000 });
  } finally {
    if (pid) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    await rm(cwd, { recursive: true, force: true });
  }
}, 10000);

it('allows the Codex launcher to finish delayed stdin cleanup before killing it', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'agentdock-codex-close-'));
  const fixture = join(cwd, 'codex-acp.mjs'); const marker = join(cwd, 'released');
  await writeFile(fixture, `import readline from 'node:readline';
import { writeFileSync } from 'node:fs';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => { const m=JSON.parse(line); let result;
if(m.method === 'initialize') result={protocolVersion:m.params.protocolVersion,agentCapabilities:{},authMethods:[]};
if(m.method === 'session/new') result={sessionId:'graceful'};
if(result) process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');
});
process.stdin.on('end', () => setTimeout(() => { writeFileSync(${JSON.stringify(marker)}, 'released'); process.exit(0); }, 300));`);
  const target = createAcpRuntime({ cwd, timeoutMs: 1000, sessionStore: createRuntimeStore({ stateDir: join(cwd, 'state') }), agentRegistry: createAgentRegistry({ overrides: { codex: [process.execPath, fixture] } }) });
  try {
    const session = await target.ensureSession({ sessionKey: 'close-test', agent: 'codex', cwd, mode: 'persistent' });
    await target.close({ handle: session });
    expect(await readFile(marker, 'utf8')).toBe('released');
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

it('probes the configured Codex gateway model and an explicit override using the session startup selection', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'codex-model-discovery-'));
  const fixture = join(cwd, 'agent.mjs');
  await writeFile(fixture, `import readline from 'node:readline';
const model = process.env.agentdock_codex_model || 'wrong-default';
const configOptions = [{ id: 'model', category: 'model', type: 'select', name: 'Model', currentValue: model, options: [{ name: model, value: model }] }];
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, agentCapabilities: {}, authMethods: [] } });
  if (method === 'session/new') return send({ jsonrpc: '2.0', id, result: { sessionId: 'probe', configOptions } });
  if (method === 'session/set_config_option') return send({ jsonrpc: '2.0', id, result: { configOptions } });
});`);
  const agent = { id: 'codex', name: 'Codex', command: process.execPath, args: [fixture], protocol: 'acp' as const, cwd, model: 'gateway-default', env: {}, permissionMode: 'deny-all' as const, timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
  try {
    expect(await discoverAgentModels(agent)).toMatchObject({ defaultModel: 'gateway-default', models: [{ id: 'gateway-default' }], source: 'acp' });
    expect(await discoverAgentModels(agent, 'gateway-selected')).toMatchObject({ defaultModel: 'gateway-selected', models: [{ id: 'gateway-selected' }], source: 'acp' });
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

it('merges user-supplied extra models with ACP-discovered models, keeping existing display names', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'codex-extra-models-'));
  const fixture = join(cwd, 'agent.mjs');
  await writeFile(fixture, `import readline from 'node:readline';
const model = process.env.agentdock_codex_model || 'gateway-default';
const configOptions = [{ id: 'model', category: 'model', type: 'select', name: 'Model', currentValue: model, options: [{ name: 'Gateway Default', value: 'gateway-default' }] }];
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, agentCapabilities: {}, authMethods: [] } });
  if (method === 'session/new') return send({ jsonrpc: '2.0', id, result: { sessionId: 'probe', configOptions } });
  if (method === 'session/set_config_option') return send({ jsonrpc: '2.0', id, result: { configOptions } });
});`);
  const agent = { id: 'codex', name: 'Codex', command: process.execPath, args: [fixture], protocol: 'acp' as const, cwd, model: 'gateway-default', extraModels: ['gateway-default', 'proxy-model-1', 'proxy-model-2'], env: {}, permissionMode: 'deny-all' as const, timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
  try {
    const result = await discoverAgentModels(agent);
    // gateway-default 已由 ACP 上报，保留其显示名 "Gateway Default"，不被 extraModels 覆盖
    expect(result.models).toContainEqual({ id: 'gateway-default', name: 'Gateway Default' });
    // 反向代理模型不在 ACP 列表中，以 id 作为名称追加
    expect(result.models).toContainEqual({ id: 'proxy-model-1', name: 'proxy-model-1' });
    expect(result.models).toContainEqual({ id: 'proxy-model-2', name: 'proxy-model-2' });
    expect(result.models.length).toBe(3);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

it('seeds server model discovery cache directly from active ACP configOptions without spawning a probe', async () => {
  const agent = {
    id: 'claude-seed-test',
    name: 'Claude Seed',
    command: '/nonexistent-binary-must-not-spawn',
    args: [],
    protocol: 'acp' as const,
    cwd: '/tmp/seed-cache-test',
    extraModels: ['custom/proxy-model'],
    env: {},
    permissionMode: 'deny-all' as const,
    timeout: 10,
    capabilities: { pause: false, resume: true },
    builtin: false
  };
  const configOptions = [
    { id: 'model', category: 'model', currentValue: 'claude-opus', options: [{ value: 'claude-sonnet', name: 'Sonnet 4.5' }, { value: 'claude-opus', name: 'Opus 4.5' }] },
    { id: 'reasoning_effort', category: 'thought_level', currentValue: 'high', options: [{ value: 'low', name: '低' }, { value: 'high', name: '高' }] }
  ];

  const parsed = modelsFromConfigOptions(configOptions, agent.extraModels);
  expect(parsed).toMatchObject({
    defaultModel: 'claude-opus',
    defaultReasoningEffort: 'high',
    source: 'acp',
    models: [
      { id: 'claude-sonnet', name: 'Sonnet 4.5' },
      { id: 'claude-opus', name: 'Opus 4.5' },
      { id: 'custom/proxy-model', name: 'custom/proxy-model' }
    ],
    reasoningEfforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }]
  });

  const seeded = seedAgentModelsCache(agent, 'claude-opus', configOptions);
  expect(seeded).toEqual(parsed);
  // 命中服务端已预热缓存，不会启动 nonexistent CLI 探测。
  expect(await discoverAgentModels(agent, 'claude-opus')).toEqual(parsed);
});

it('deduplicates concurrent discoverAgentModels probes with single-flight sharing', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'agentdock-single-flight-'));
  const fixture = join(cwd, 'agent.mjs');
  const spawnLog = join(cwd, 'spawns.log');
  await writeFile(fixture, `import readline from 'node:readline';
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(spawnLog)}, '1\\n');
const configOptions = [{ id: 'model', category: 'model', type: 'select', name: 'Model', currentValue: 'sf-model', options: [{ name: 'SF Model', value: 'sf-model' }] }];
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') return setTimeout(() => send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, agentCapabilities: {}, authMethods: [] } }), 120);
  if (method === 'session/new') return send({ jsonrpc: '2.0', id, result: { sessionId: 'probe', configOptions } });
  if (method === 'session/set_config_option') return send({ jsonrpc: '2.0', id, result: { configOptions } });
});`);
  const agent = { id: 'sf-agent', name: 'SF Agent', command: process.execPath, args: [fixture], protocol: 'acp' as const, cwd, env: {}, permissionMode: 'deny-all' as const, timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
  try {
    const [first, second] = await Promise.all([
      discoverAgentModels(agent),
      discoverAgentModels(agent)
    ]);
    expect(first).toEqual(second);
    expect(first.models).toEqual([{ id: 'sf-model', name: 'SF Model' }]);
    const spawns = (await readFile(spawnLog, 'utf8')).trim().split('\n').filter(Boolean);
    expect(spawns).toHaveLength(1);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

describe('OMP CLI model discovery (#112)', () => {
  it('parses omp models --json output, filters non-chat models, deduplicates selectors, and falls back to plain-text tables', () => {
    const jsonOutput = JSON.stringify({
      models: [
        {
          provider: 'anthropic',
          kind: 'chat',
          id: 'claude-sonnet-4-5',
          selector: 'anthropic/claude-sonnet-4-5',
          name: 'Claude Sonnet 4.5',
          thinking: ['minimal', 'low', 'medium', 'high']
        },
        {
          provider: 'anthropic',
          kind: 'chat',
          id: 'claude-sonnet-4-5',
          selector: 'anthropic/claude-sonnet-4-5',
          name: 'Duplicate Name Ignored',
          thinking: ['low']
        },
        {
          provider: 'openai',
          kind: 'embedding',
          id: 'text-embedding-3-large',
          selector: 'openai/text-embedding-3-large',
          name: 'Embedding Model'
        },
        {
          provider: 'magpie',
          id: 'cpa/claude-opus-5-5',
          name: 'Claude Opus 5.5',
          thinking: ['low', 'high', 'max']
        }
      ]
    });
    const parsed = parseOmpModelsOutput(jsonOutput);
    expect(parsed.models).toEqual([
      { id: 'anthropic/claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
      { id: 'magpie/cpa/claude-opus-5-5', name: 'Claude Opus 5.5' }
    ]);
    expect(parsed.thinkingByKey.get('anthropic/claude-sonnet-4-5')).toEqual([
      { id: 'minimal', name: 'minimal' },
      { id: 'low', name: 'low' },
      { id: 'medium', name: 'medium' },
      { id: 'high', name: 'high' }
    ]);

    const tableOutput = [
      'magpie (2)',
      '┌────────────────────┬─────────┬─────────┬────────────────┬────────┐',
      '│ model              │ context │ max-out │ thinking       │ images │',
      '├────────────────────┼─────────┼─────────┼────────────────┼────────┤',
      '│ doubao/glm-5-3     │    300K │    131K │ low,high,max   │ yes    │',
      '│ doubao/plain-chat  │    128K │     16K │ -              │ no     │',
      '└────────────────────┴─────────┴─────────┴────────────────┴────────┘'
    ].join('\n');
    const fallbackParsed = parseOmpModelsOutput(tableOutput);
    expect(fallbackParsed.models).toEqual([
      { id: 'magpie/doubao/glm-5-3', name: 'doubao/glm-5-3' },
      { id: 'magpie/doubao/plain-chat', name: 'doubao/plain-chat' }
    ]);
    expect(fallbackParsed.thinkingByKey.get('magpie/doubao/glm-5-3')).toEqual([
      { id: 'low', name: 'low' },
      { id: 'high', name: 'high' },
      { id: 'max', name: 'max' }
    ]);
    expect(fallbackParsed.thinkingByKey.has('magpie/doubao/plain-chat')).toBe(false);
  });

  it('extracts defaultModel and defaultThinkingLevel from OMP config.yml', () => {
    expect(extractOmpConfigDefaults(`
# OMP config
modelRoles:
  default: "magpie/cpa/claude-sonnet-5-5" # comment
  fast: magpie/doubao/auto
defaultThinkingLevel: high
`)).toEqual({
      defaultModel: 'magpie/cpa/claude-sonnet-5-5',
      defaultReasoningEffort: 'high'
    });
  });

  it('discovers OMP models, thinking levels, and config.yml defaults for engine=herder, supports custom agent IDs and positive TTL with models.yml invalidation', async () => {
    resetAgentModelsProbeStateForTests();
    const root = await mkdtemp(join(tmpdir(), 'agentdock-omp-discovery-'));
    try {
      const home = join(root, 'home');
      const ompAgentDir = join(home, '.omp', 'agent');
      await mkdir(ompAgentDir, { recursive: true });
      const modelsYml = join(ompAgentDir, 'models.yml');
      const configYml = join(ompAgentDir, 'config.yml');
      const spawnLog = join(root, 'omp-spawns.log');
      const payloadFile = join(root, 'omp-models-payload.json');
      await writeFile(configYml, 'modelRoles:\n  default: magpie/cpa/claude-sonnet-5-5\ndefaultThinkingLevel: high\n', 'utf8');
      await writeFile(modelsYml, 'version: 1\n', 'utf8');
      await writeFile(payloadFile, JSON.stringify({
        models: [
          {
            provider: 'magpie',
            kind: 'chat',
            id: 'cpa/claude-sonnet-5-5',
            selector: 'magpie/cpa/claude-sonnet-5-5',
            name: 'Claude Sonnet 5.5',
            thinking: ['low', 'medium', 'high', 'max']
          },
          {
            provider: 'magpie',
            kind: 'chat',
            id: 'doubao/auto',
            selector: 'magpie/doubao/auto',
            name: '自动',
            thinking: ['low', 'medium']
          }
        ]
      }), 'utf8');

      const fakeOmp = join(root, 'omp');
      await writeFile(fakeOmp, `#!/bin/sh
echo "$@" >> ${JSON.stringify(spawnLog)}
if [ "$1" = "models" ] && [ "$2" = "--json" ]; then
  cat ${JSON.stringify(payloadFile)}
  exit 0
fi
exit 1
`, 'utf8');
      await chmod(fakeOmp, 0o755);

      let clock = 5_000_000;
      const now = () => clock;
      const agent = {
        id: 'omp',
        name: 'OMP',
        command: fakeOmp,
        args: [],
        protocol: 'pty' as const,
        engine: 'herder' as const,
        cwd: root,
        env: { HOME: home },
        permissionMode: 'full-trust' as const,
        timeout: 30,
        capabilities: { pause: false, resume: true },
        builtin: true
      };

      const first = await discoverAgentModels(agent, undefined, false, 'herder', { now });
      expect(first).toEqual({
        models: [
          { id: 'magpie/cpa/claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
          { id: 'magpie/doubao/auto', name: '自动' }
        ],
        defaultModel: 'magpie/cpa/claude-sonnet-5-5',
        reasoningEfforts: [
          { id: 'low', name: 'low' },
          { id: 'medium', name: 'medium' },
          { id: 'high', name: 'high' },
          { id: 'max', name: 'max' }
        ],
        defaultReasoningEffort: 'high',
        source: 'cli'
      });
      // 成功 CLI 结果进入 lastGoodCache，供路由策略同步读取。
      expect(getCachedAgentModels(agent, undefined, 'herder', clock)).toEqual(first);

      // 超过负缓存 90s（但在正缓存 5 分钟内）依然命中缓存，不重复拉起 omp 子进程。
      clock += ACP_MODEL_NEGATIVE_CACHE_TTL_MS + 30_000;
      const cachedHit = await discoverAgentModels(agent, undefined, false, 'herder', { now });
      expect(cachedHit).toEqual(first);
      expect((await readFile(spawnLog, 'utf8')).trim().split('\n')).toHaveLength(1);

      // 请求指定模型时返回该模型对应的 thinking 列表（doubao/auto 仅支持 low/medium，不返回不匹配的 high 默认值）。
      const specific = await discoverAgentModels(agent, 'magpie/doubao/auto', false, 'herder', { now });
      expect(specific.reasoningEfforts).toEqual([
        { id: 'low', name: 'low' },
        { id: 'medium', name: 'medium' }
      ]);
      expect(specific.defaultReasoningEffort).toBeUndefined();

      // 修改 ~/.omp/agent/models.yml 后，即使仍在 5 分钟 TTL 内也会立即失效缓存并重新探测。
      await writeFile(payloadFile, JSON.stringify({
        models: [
          {
            provider: 'magpie',
            kind: 'chat',
            id: 'cpa/claude-opus-5-5',
            selector: 'magpie/cpa/claude-opus-5-5',
            name: 'Claude Opus 5.5',
            thinking: ['high', 'max']
          }
        ]
      }), 'utf8');
      await writeFile(modelsYml, 'version: 2\n', 'utf8');
      const future = new Date(Date.now() + 3_000);
      await utimes(modelsYml, future, future);
      const afterModelsChange = await discoverAgentModels(agent, undefined, false, 'herder', { now });
      expect(afterModelsChange.models).toEqual([{ id: 'magpie/cpa/claude-opus-5-5', name: 'Claude Opus 5.5' }]);

      // 自定义 Agent ID（如 my-oh-my-pi）只要 command 指向 omp，同样走 OMP 探测逻辑。
      const customAgent = { ...agent, id: 'my-oh-my-pi', model: 'magpie/cpa/claude-opus-5-5' };
      const customRes = await discoverAgentModels(customAgent, undefined, false, 'herder', { now });
      expect(customRes.source).toBe('cli');
      expect(customRes.models).toEqual([{ id: 'magpie/cpa/claude-opus-5-5', name: 'Claude Opus 5.5' }]);
      expect(customRes.defaultModel).toBe('magpie/cpa/claude-opus-5-5');
    } finally {
      resetAgentModelsProbeStateForTests();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('falls back to plain-text `omp models` if an older OMP CLI rejects `--json`', async () => {
    resetAgentModelsProbeStateForTests();
    const root = await mkdtemp(join(tmpdir(), 'agentdock-omp-fallback-'));
    try {
      const fakeOmp = join(root, 'omp');
      await writeFile(fakeOmp, `#!/bin/sh
if [ "$2" = "--json" ]; then
  echo "unknown flag --json" >&2
  exit 2
fi
cat <<'EOF'
magpie (1)
┌────────────────────┬─────────┬─────────┬──────────────┬────────┐
│ model              │ context │ max-out │ thinking     │ images │
├────────────────────┼─────────┼─────────┼──────────────┼────────┤
│ doubao/glm-5-3     │    300K │    131K │ low,high     │ yes    │
└────────────────────┴─────────┴─────────┴──────────────┴────────┘
EOF
`, 'utf8');
      await chmod(fakeOmp, 0o755);

      const agent = {
        id: 'omp',
        name: 'OMP',
        command: fakeOmp,
        args: [],
        protocol: 'pty' as const,
        engine: 'herder' as const,
        cwd: root,
        env: { HOME: root },
        permissionMode: 'full-trust' as const,
        timeout: 30,
        capabilities: { pause: false, resume: true },
        builtin: true
      };
      const result = await discoverAgentModels(agent, undefined, true, 'herder');
      expect(result).toMatchObject({
        source: 'cli',
        models: [{ id: 'magpie/doubao/glm-5-3', name: 'doubao/glm-5-3' }],
        reasoningEfforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }]
      });
    } finally {
      resetAgentModelsProbeStateForTests();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('Cursor Agent CLI model discovery', () => {
  it('parses cursor-agent --list-models output, extracts defaultModel, strips status suffixes/ANSI/zero-width chars, and deduplicates', () => {
    const output = [
      '\x1b[1mAvailable models\x1b[0m',
      '',
      'auto - Auto (current, default)',
      'gpt-5.3-codex-high - Codex 5.3 High',
      'gpt-5.3-codex-high - Duplicate Ignored',
      'grok-4.7-low-fast - Grok 4.7 Low Fast\u200b\u200b',
      'sonnet-4 - Claude Sonnet 4 (current)'
    ].join('\n');

    expect(parseCursorModelsOutput(output)).toEqual({
      defaultModel: 'auto',
      models: [
        { id: 'auto', name: 'Auto' },
        { id: 'gpt-5.3-codex-high', name: 'Codex 5.3 High' },
        { id: 'grok-4.7-low-fast', name: 'Grok 4.7 Low Fast' },
        { id: 'sonnet-4', name: 'Claude Sonnet 4' }
      ]
    });
  });

  it('never invokes desktop Cursor IDE binaries (`cursor`, `/usr/local/bin/cursor`, `*Cursor.app*`) when planning Cursor CLI invocations', () => {
    const argsCandidates = [['--list-models'], ['models']];

    const bareCursor = resolveCursorCliInvocations(
      { id: 'cursor', command: 'cursor' } as any,
      argsCandidates
    );
    expect(bareCursor).toEqual([
      { command: 'cursor-agent', args: ['--list-models'] },
      { command: 'cursor-agent', args: ['models'] }
    ]);

    const usrLocalCursor = resolveCursorCliInvocations(
      { id: 'cursor', command: '/usr/local/bin/cursor' } as any,
      argsCandidates
    );
    expect(usrLocalCursor).toEqual([
      { command: 'cursor-agent', args: ['--list-models'] },
      { command: 'cursor-agent', args: ['models'] }
    ]);

    const explicitCursorPath = resolveCursorCliInvocations(
      { id: 'cursor', command: '/Applications/Cursor.app/Contents/Resources/app/bin/cursor' } as any,
      argsCandidates
    );
    expect(explicitCursorPath).toEqual([
      { command: 'cursor-agent', args: ['--list-models'] },
      { command: 'cursor-agent', args: ['models'] }
    ]);

    const agentBinary = resolveCursorCliInvocations(
      { id: 'cursor', command: '/Users/me/.local/bin/agent' } as any,
      argsCandidates
    );
    expect(agentBinary).toEqual([
      { command: '/Users/me/.local/bin/agent', args: ['--list-models'] },
      { command: '/Users/me/.local/bin/agent', args: ['models'] },
      { command: 'cursor-agent', args: ['--list-models'] },
      { command: 'cursor-agent', args: ['models'] }
    ]);
  });

  it('ignores desktop `cursor` path and discovers models via `~/.local/bin/cursor-agent` without ever executing `cursor`', async () => {
    resetAgentModelsProbeStateForTests();
    const root = await mkdtemp(join(tmpdir(), 'agentdock-cursor-discovery-'));
    try {
      const binDir = join(root, 'bin');
      const localBinDir = join(root, '.local', 'bin');
      await mkdir(binDir, { recursive: true });
      await mkdir(localBinDir, { recursive: true });
      const ideCallLog = join(root, 'ide-calls.log');
      const fakeCursor = join(binDir, 'cursor');
      const fakeCursorAgent = join(localBinDir, 'cursor-agent');
      await writeFile(fakeCursor, `#!/bin/sh
echo "$@" >> ${JSON.stringify(ideCallLog)}
exit 1
`, 'utf8');
      await writeFile(fakeCursorAgent, `#!/bin/sh
if [ "$1" = "--list-models" ]; then
  echo "Available models"
  echo ""
  echo "auto - Auto (current, default)"
  echo "composer-2.5 - Composer 2.5"
  exit 0
fi
exit 1
`, 'utf8');
      await chmod(fakeCursor, 0o755);
      await chmod(fakeCursorAgent, 0o755);

      const agent = {
        id: 'cursor',
        name: 'Cursor Agent',
        command: fakeCursor,
        args: [],
        protocol: 'pty' as const,
        engine: 'herder' as const,
        cwd: root,
        env: { HOME: root, PATH: binDir },
        permissionMode: 'full-trust' as const,
        timeout: 30,
        capabilities: { pause: false, resume: true },
        builtin: true
      };

      const result = await discoverAgentModels(agent, undefined, true, 'herder');
      expect(result).toEqual({
        models: [
          { id: 'auto', name: 'Auto' },
          { id: 'composer-2.5', name: 'Composer 2.5' }
        ],
        defaultModel: 'auto',
        reasoningEfforts: [],
        source: 'cli'
      });

      await expect(readFile(ideCallLog, 'utf8')).rejects.toThrow();
    } finally {
      resetAgentModelsProbeStateForTests();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('prefers `cursor-agent` over bare `cursor` when `agent.command` is `cursor`', async () => {
    resetAgentModelsProbeStateForTests();
    const root = await mkdtemp(join(tmpdir(), 'agentdock-cursor-prefer-cli-'));
    try {
      const binDir = join(root, 'bin');
      await mkdir(binDir, { recursive: true });
      const cursorLog = join(root, 'cursor-ide.log');
      const fakeCursor = join(binDir, 'cursor');
      const fakeCursorAgent = join(binDir, 'cursor-agent');
      await writeFile(fakeCursor, `#!/bin/sh
echo "$@" >> ${JSON.stringify(cursorLog)}
exit 1
`, 'utf8');
      await writeFile(fakeCursorAgent, `#!/bin/sh
if [ "$1" = "--list-models" ]; then
  echo "gpt-5.3-codex - Codex 5.3"
  exit 0
fi
exit 1
`, 'utf8');
      await chmod(fakeCursor, 0o755);
      await chmod(fakeCursorAgent, 0o755);

      const agent = {
        id: 'cursor',
        name: 'Cursor Agent',
        command: 'cursor',
        args: [],
        protocol: 'pty' as const,
        engine: 'herder' as const,
        cwd: root,
        env: { HOME: root, PATH: `${binDir}:/usr/bin:/bin` },
        permissionMode: 'full-trust' as const,
        timeout: 30,
        capabilities: { pause: false, resume: true },
        builtin: true
      };

      const result = await discoverAgentModels(agent, undefined, true, 'herder');
      expect(result.source).toBe('cli');
      expect(result.models).toEqual([{ id: 'gpt-5.3-codex', name: 'Codex 5.3' }]);
      await expect(readFile(cursorLog, 'utf8')).rejects.toThrow();
    } finally {
      resetAgentModelsProbeStateForTests();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('passes --trust before acp during ACP model discovery for cursor-agent under full-trust only (#125)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cursor-acp-model-probe-'));
    const createProbeBin = async (dir: string, logPath: string) => {
      const binPath = join(dir, 'cursor-agent');
      await writeFile(binPath, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import readline from 'node:readline';

if (!process.argv.slice(2).includes('acp')) process.exit(1);
writeFileSync(${JSON.stringify(logPath)}, JSON.stringify(process.argv.slice(2)));
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, agentCapabilities: {}, authMethods: [] } });
  if (method === 'session/new') {
    if (!process.argv.slice(2).includes('--trust')) {
      return send({ jsonrpc: '2.0', id, error: { code: -32600, message: 'Workspace Trust Required' } });
    }
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: 'probe',
        configOptions: [{ id: 'model', category: 'model', type: 'select', name: 'Model', currentValue: 'sonnet-4', options: [{ name: 'Sonnet 4', value: 'sonnet-4' }] }]
      }
    });
  }
});
`, 'utf8');
      await chmod(binPath, 0o755);
      return binPath;
    };

    try {
      const trustedLog = join(root, 'trusted-argv.json');
      const trustedBin = await createProbeBin(root, trustedLog);
      const trustedResult = await discoverAgentModels({
        id: 'cursor',
        name: 'Cursor Agent',
        command: trustedBin,
        args: ['acp'],
        protocol: 'acp',
        cwd: root,
        env: {},
        permissionMode: 'full-trust',
        timeout: 10,
        capabilities: { pause: false, resume: true },
        builtin: true
      });
      expect(trustedResult.source).toBe('acp');
      expect(trustedResult.models).toEqual([{ id: 'sonnet-4', name: 'Sonnet 4' }]);
      expect(JSON.parse(await readFile(trustedLog, 'utf8'))).toEqual(['--trust', 'acp']);

      const askDir = join(root, 'ask');
      await mkdir(askDir, { recursive: true });
      const askLog = join(askDir, 'ask-argv.json');
      const askBin = await createProbeBin(askDir, askLog);
      await discoverAgentModels({
        id: 'cursor',
        name: 'Cursor Agent',
        command: askBin,
        args: ['acp'],
        protocol: 'acp',
        cwd: askDir,
        env: {},
        permissionMode: 'ask',
        timeout: 10,
        capabilities: { pause: false, resume: true },
        builtin: true
      });
      expect(JSON.parse(await readFile(askLog, 'utf8'))).toEqual(['acp']);
    } finally {
      resetAgentModelsProbeStateForTests();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('Antigravity / Gemini Helium model discovery & cache freshness', () => {
  it('prefers authoritative configOptions model IDs over legacy effort-suffixed availableModelIds in modelsFromAcpStatus', () => {
    const result = modelsFromAcpStatus({
      models: {
        currentModelId: 'gemini-4-neon-high',
        availableModelIds: [
          'gemini-4-neon-high',
          'gemini-4-neon-xhigh',
          'gemini-helium-high',
          'gemini-helium-xhigh'
        ]
      },
      details: {
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: 'gemini-4-neon',
            options: [
              { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
              { value: 'gemini-helium', name: 'Gemini Helium' }
            ]
          },
          {
            id: 'thought_level',
            category: 'thought_level',
            currentValue: 'high',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
              { value: 'xhigh', name: 'Extra' }
            ]
          }
        ]
      }
    });

    expect(result).toEqual({
      models: [
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { id: 'gemini-helium', name: 'Gemini Helium' }
      ],
      defaultModel: 'gemini-4-neon',
      reasoningEfforts: [
        { id: 'low', name: 'Low' },
        { id: 'medium', name: 'Medium' },
        { id: 'high', name: 'High' },
        { id: 'xhigh', name: 'Extra' }
      ],
      defaultReasoningEffort: 'high',
      source: 'acp'
    });
  });

  it('parses agy models output generically across non-4 model families while preserving non-effort suffixes', () => {
    const raw = [
      '\r⠋ Fetching available models...\rgemini-4-neon-high            Gemini 4 Neon (High)',
      'gemini-4-neon-xhigh           Gemini 4 Neon (XHigh)',
      'gemini-helium-high            Gemini Helium (High)',
      'gemini-helium-xhigh           Gemini Helium (XHigh)',
      'gemini-helium-medium          Gemini Helium (Medium)',
      'gemini-helium-low             Gemini Helium (Low)',
      'gemini-pro-orchestrator-neon  Orchestrator (Neon)',
      'gemini-pro-orchestrator       Orchestrator (Carbon)',
      'claude-opus-5-5-low           Claude Opus 5.5 (Low)',
      'claude-opus-5-5-high          Claude Opus 5.5 (High)'
    ].join('\n');

    const parsed = parseAntigravityModelsOutput(raw);
    expect(parsed.models).toEqual([
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { id: 'gemini-helium', name: 'Gemini Helium' },
      { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
      { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }
    ]);
    expect(parsed.effortsByModel.get('gemini-helium')).toEqual([
      { id: 'low', name: 'Low' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' },
      { id: 'xhigh', name: 'XHigh' }
    ]);
    expect(parsed.effortsByModel.has('gemini-pro-orchestrator-neon')).toBe(false);
  });

  it('bypasses stale active-session configOptions lacking a newly rolled-out model and refreshes base + sibling caches', async () => {
    resetAgentModelsProbeStateForTests();
    try {
      const agent = {
        id: 'antigravity',
        name: 'Google Antigravity',
        command: '/nonexistent-agy',
        args: ['acp'],
        protocol: 'acp' as const,
        cwd: '/tmp/agy-fresh-cache',
        env: {},
        permissionMode: 'full-trust' as const,
        timeout: 30,
        capabilities: { pause: false, resume: true },
        builtin: true
      };

      const preHeliumOptions = [
        {
          id: 'model',
          category: 'model',
          currentValue: 'gemini-4-neon',
          options: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }
          ]
        }
      ];
      // 模拟上线前已缓存过基础目录与 gemini-4-neon 目录（指纹未变，因是服务端推送）
      seedAgentModelsCache(agent, 'gemini-4-neon', preHeliumOptions, 1_000, 'fp-same');
      expect(getCachedAgentModels(agent, undefined, 'acpx', 1_500)?.models.map(m => m.id)).toEqual([
        'gemini-4-neon',
        'gemini-4-carbon'
      ]);

      const probeAcp = vi.fn(async () => ({
        models: [
          { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
          { id: 'gemini-helium', name: 'Gemini Helium' }
        ],
        defaultModel: 'gemini-4-neon',
        reasoningEfforts: [
          { id: 'low', name: 'Low' },
          { id: 'high', name: 'High' },
          { id: 'xhigh', name: 'Extra' }
        ],
        defaultReasoningEffort: 'high',
        source: 'acp' as const
      }));

      // 请求刚上线的 gemini-helium：老活跃会话目录不包含它 -> 必须跳过短路并走真实 ACP 探测！
      const discovered = await discoverAgentModels(agent, 'gemini-helium', false, 'acpx', {
        now: () => 2_000,
        externalConfigFingerprint: 'fp-same',
        getActiveConfigOptions: () => preHeliumOptions,
        probeAcp
      });
      expect(probeAcp).toHaveBeenCalledTimes(1);
      expect(discovered.models.map(m => m.id)).toContain('gemini-helium');

      // 同时基础目录缓存已被同步刷新，不会再残留上线前的 2 模型旧列表
      expect(getCachedAgentModels(agent, undefined, 'acpx', 2_500)?.models.map(m => m.id)).toEqual([
        'gemini-4-neon',
        'gemini-4-carbon',
        'gemini-helium'
      ]);
    } finally {
      resetAgentModelsProbeStateForTests();
    }
  });

  it('retries ACP model discovery without stale agent.model when gateway rejects it with 403 (Issue #150)', async () => {
    resetAgentModelsProbeStateForTests();
    const cwd = await mkdtemp(join(tmpdir(), 'claude-403-discovery-'));
    const fixture = join(cwd, 'claude-agent-acp-gateway-probe.mjs');
    const traceFile = join(cwd, 'probe-trace.log');
    await writeFile(fixture, `import { appendFileSync } from 'node:fs';
import readline from 'node:readline';
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
const traceFile = ${JSON.stringify(traceFile)};
const configOptions = [{
  id: 'model',
  category: 'model',
  type: 'select',
  name: 'Model',
  currentValue: 'DeepSeek-V4.1-Flash-1214',
  options: [{ value: 'DeepSeek-V4.1-Flash-1214', name: 'DeepSeek-V4.1-Flash-1214' }]
}];
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params = {} } = JSON.parse(line);
  if (method === 'initialize') {
    return send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, agentCapabilities: {}, authMethods: [] } });
  }
  if (method === 'session/new') {
    appendFileSync(traceFile, 'session/new\\n');
    return send({ jsonrpc: '2.0', id, result: { sessionId: 'probe-403', configOptions } });
  }
  if (method === 'session/set_config_option') {
    appendFileSync(traceFile, 'set_config_option:' + params.configId + '=' + params.value + '\\n');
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
    return send({ jsonrpc: '2.0', id, result: { configOptions } });
  }
});`, 'utf8');

    const claudeAgent = {
      id: 'claude',
      name: 'Claude Code',
      command: process.execPath,
      args: [fixture],
      protocol: 'acp' as const,
      cwd,
      model: 'ep-20261105140024-gtp8b',
      env: {},
      permissionMode: 'full-trust' as const,
      timeout: 15,
      capabilities: { pause: false, resume: true },
      builtin: true
    };
    try {
      const discovered = await discoverAgentModels(claudeAgent, undefined, true, 'acpx');
      const trace = await readFile(traceFile, 'utf8');
      expect(trace).toContain('set_config_option:model=ep-20261105140024-gtp8b');
      expect(discovered.source).toBe('acp');
      expect(discovered.warning).toBeUndefined();
      expect(discovered.models).toEqual([{ id: 'DeepSeek-V4.1-Flash-1214', name: 'DeepSeek-V4.1-Flash-1214' }]);
      expect(discovered.defaultModel).toBe('DeepSeek-V4.1-Flash-1214');

      // 验证 getVerifiedCachedAgentModelIds 在 model 变化时仍命中同一运行时配置，但在 env 变更时自动失效
      expect(getVerifiedCachedAgentModelIds({ ...claudeAgent, model: 'other-model' }, 'acpx')).toEqual(['DeepSeek-V4.1-Flash-1214']);
      expect(getVerifiedCachedAgentModelIds({ ...claudeAgent, env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9999' } }, 'acpx')).toBeUndefined();
    } finally {
      resetAgentModelsProbeStateForTests();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('never falls back to returning a stale agent.model as defaultModel when probe fails and models is empty (Issue #150)', async () => {
    resetAgentModelsProbeStateForTests();
    const claudeAgent = {
      id: 'claude',
      name: 'Claude Code',
      command: '/nonexistent-claude',
      args: [],
      protocol: 'acp' as const,
      cwd: '/tmp/claude-empty-fallback',
      model: 'ep-20261105140024-gtp8b',
      env: {},
      permissionMode: 'full-trust' as const,
      timeout: 15,
      capabilities: { pause: false, resume: true },
      builtin: true
    };
    const seenModels: Array<string | undefined> = [];
    const probeAcp = vi.fn(async (target: typeof claudeAgent, model?: string) => {
      seenModels.push(model ?? target.model);
      throw new Error("API error: 403 The requested model 'ep-20261105140024-gtp8b' is not available for this API key");
    });
    const probeCli = vi.fn(async () => []);

    const result = await discoverAgentModels(claudeAgent, undefined, true, 'acpx', {
      probeAcp,
      probeCli
    });
    expect(seenModels).toEqual(['ep-20261105140024-gtp8b', undefined]);
    expect(result.source).toBe('agent');
    expect(result.models).toEqual([]);
    expect(result.defaultModel).toBeUndefined();
    expect(result.warning).toBeTruthy();
    expect(getVerifiedCachedAgentModelIds(claudeAgent, 'acpx')).toBeUndefined();
  });

  it('does not retry ACP probe on non-model 401/403 region errors and still omits stale defaultModel', async () => {
    resetAgentModelsProbeStateForTests();
    const claudeAgent = {
      id: 'claude',
      name: 'Claude Code',
      command: '/nonexistent-claude',
      args: [],
      protocol: 'acp' as const,
      cwd: '/tmp/claude-auth-fail',
      model: 'ep-20261105140024-gtp8b',
      env: {},
      permissionMode: 'full-trust' as const,
      timeout: 15,
      capabilities: { pause: false, resume: true },
      builtin: true
    };
    const probeAcp = vi.fn(async () => {
      throw new Error('API error: 401 Unauthorized: invalid_api_key');
    });
    const probeCli = vi.fn(async () => []);

    const result = await discoverAgentModels(claudeAgent, undefined, true, 'acpx', {
      probeAcp,
      probeCli
    });
    expect(probeAcp).toHaveBeenCalledTimes(1);
    expect(result.models).toEqual([]);
    expect(result.defaultModel).toBeUndefined();
    expect(result.warning).toBeTruthy();
  });

  it('preserves opaque dsh-acp wire IDs and defaultModel while attaching readable displayId without affecting plain models', () => {
    const DSH_FLASH = '["magpie","workbuddy/deepseek-v4.1-flash"]';
    const DSH_RAW_NO_NAME = '["magpie","workbuddy/glm-5.4"]';
    const DSH_EXTRA = '["deepseek","deepseek-chat"]';

    const fromStatus = modelsFromAcpStatus({
      state: 'idle',
      details: {
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: DSH_FLASH,
            options: [
              { value: DSH_FLASH, name: 'DeepSeek V4.1 Flash · WorkBuddy' },
              // 缺省 name 或 name 等于原始 JSON 数组时回退为可读 displayId
              { value: DSH_RAW_NO_NAME, name: DSH_RAW_NO_NAME },
              // 普通含 `/` 模型不应被添加 displayId
              { value: 'openai/gpt-5.4', name: 'GPT-5.4' }
            ]
          }
        ]
      }
    } as any);

    expect(fromStatus).toEqual({
      models: [
        {
          id: DSH_FLASH,
          name: 'DeepSeek V4.1 Flash · WorkBuddy',
          displayId: 'magpie/workbuddy/deepseek-v4.1-flash'
        },
        {
          id: DSH_RAW_NO_NAME,
          name: 'magpie/workbuddy/glm-5.4',
          displayId: 'magpie/workbuddy/glm-5.4'
        },
        {
          id: 'openai/gpt-5.4',
          name: 'GPT-5.4'
        }
      ],
      defaultModel: DSH_FLASH,
      reasoningEfforts: [],
      source: 'acp'
    });

    const fromConfig = modelsFromConfigOptions(
      [
        {
          id: 'model',
          category: 'model',
          currentValue: DSH_FLASH,
          options: [
            { value: DSH_FLASH, name: 'DeepSeek V4.1 Flash · WorkBuddy' }
          ]
        }
      ],
      [DSH_EXTRA, 'provider-a/custom-model']
    );
    expect(fromConfig?.defaultModel).toBe(DSH_FLASH);
    expect(fromConfig?.models).toEqual([
      {
        id: DSH_FLASH,
        name: 'DeepSeek V4.1 Flash · WorkBuddy',
        displayId: 'magpie/workbuddy/deepseek-v4.1-flash'
      },
      {
        id: DSH_EXTRA,
        name: 'deepseek/deepseek-chat',
        displayId: 'deepseek/deepseek-chat'
      },
      {
        id: 'provider-a/custom-model',
        name: 'provider-a/custom-model'
      }
    ]);
  });
});
