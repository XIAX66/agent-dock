import { describe, expect, it } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import type { AgentConfig } from '@agent-dock/agent-dock-shared';
import { AgentDockRuntime, mergeDiscoveredAgent } from './index.js';

const baseAgent: AgentConfig = { id: 'claude', name: 'Claude', command: 'claude', args: [], protocol: 'auto', env: {}, permissionMode: 'full-trust', timeout: 600, capabilities: { pause: false, resume: true }, builtin: true, version: '1.0' };

function runtime() {
  const repos = createRepositories(':memory:');
  const rt = new AgentDockRuntime(repos, { probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }), driverFactory: () => ({ start: async () => {}, send: async () => {}, interrupt: async () => {}, resume: async () => {}, stop: async () => {} }) });
  return { repos, rt };
}

describe('mergeDiscoveredAgent', () => {
  it('首次发现强制完全访问', () => {
    const merged = mergeDiscoveredAgent(undefined, { ...baseAgent, permissionMode: 'ask' });
    expect(merged.permissionMode).toBe('full-trust');
    expect(merged.disabled).toBe(false);
  });

  it('面板编辑（command/model/env/systemPrompt）重启不丢，version 用新探测值', () => {
    const stored: AgentConfig = { ...baseAgent, command: '/custom/claude', model: 'opus-x', env: { FOO: '1' }, systemPrompt: 'hi', version: '0.9' };
    const merged = mergeDiscoveredAgent(stored, { ...baseAgent, command: 'claude', version: '2.0' });
    expect(merged.command).toBe('/custom/claude');
    expect(merged.model).toBe('opus-x');
    expect(merged.env).toEqual({ FOO: '1' });
    expect(merged.systemPrompt).toBe('hi');
    expect(merged.version).toBe('2.0');
    expect(merged.permissionMode).toBe('full-trust');
  });

  it('停用状态在重新发现后不复活', () => {
    const stored: AgentConfig = { ...baseAgent, disabled: true };
    const merged = mergeDiscoveredAgent(stored, { ...baseAgent, version: '2.0' });
    expect(merged.disabled).toBe(true);
    expect(merged.version).toBe('2.0');
  });

  it('自动将历史持久化的桌面 IDE 启动器（cursor / /usr/local/bin/cursor / Cursor.app / kiro）迁移到无头 CLI', () => {
    const discoveredCursor: AgentConfig = { ...baseAgent, id: 'cursor', name: 'Cursor Agent', command: 'cursor-agent', args: ['acp'] };
    for (const legacyCmd of ['cursor', '/usr/local/bin/cursor', '/Applications/Cursor.app/Contents/Resources/app/bin/cursor']) {
      const merged = mergeDiscoveredAgent({ ...discoveredCursor, command: legacyCmd, args: [] }, discoveredCursor);
      expect(merged.command).toBe('cursor-agent');
    }

    const customAgentCmd = mergeDiscoveredAgent(
      { ...discoveredCursor, command: '/Users/me/.local/bin/cursor-agent', args: [] },
      discoveredCursor
    );
    expect(customAgentCmd.command).toBe('/Users/me/.local/bin/cursor-agent');

    const discoveredKiro: AgentConfig = { ...baseAgent, id: 'kiro', name: 'Kiro', command: 'kiro-cli-chat' };
    const mergedKiro = mergeDiscoveredAgent({ ...discoveredKiro, command: '/usr/local/bin/kiro' }, discoveredKiro);
    expect(mergedKiro.command).toBe('kiro-cli-chat');
  });
});

describe('agent admin CRUD', () => {
  it('initialize 合并：编辑保留、version 刷新、停用内置不复活', async () => {
    const { repos, rt } = runtime();
    await rt.initialize([{ ...baseAgent, version: '1.0' }]);
    await rt.updateAgent('claude', { ...(await repos.agents.get('claude'))!, command: '/custom/claude' });
    await rt.initialize([{ ...baseAgent, command: 'claude', version: '2.0' }]);
    const after = await repos.agents.get('claude');
    expect(after?.command).toBe('/custom/claude');
    expect(after?.version).toBe('2.0');

    await rt.deleteAgent('claude');
    await rt.initialize([{ ...baseAgent, version: '3.0' }]);
    const deleted = await repos.agents.get('claude');
    expect(deleted?.disabled).toBe(true);
    expect((await rt.listAgents()).some(a => a.id === 'claude')).toBe(false);
    expect((await rt.listAgents(true)).some(a => a.id === 'claude')).toBe(true);
    repos.close();
  });

  it('create/update/delete 自定义 agent', async () => {
    const { repos, rt } = runtime();
    const custom = await rt.createAgent({ id: 'my-bot', name: 'My Bot', command: 'my-bot', protocol: 'jsonl' });
    expect(custom.builtin).toBe(false);
    await expect(rt.createAgent({ id: 'my-bot', name: 'Dup', command: 'x' })).rejects.toMatchObject({ code: 'AGENT_EXISTS' });
    await expect(rt.createAgent({ id: 'claude', name: 'X', command: 'x' })).rejects.toMatchObject({ code: 'AGENT_ID_RESERVED' });

    const updated = await rt.updateAgent('my-bot', { ...custom, name: 'Renamed' });
    expect(updated.name).toBe('Renamed');
    await expect(rt.updateAgent('my-bot', { ...updated, id: 'other' })).rejects.toMatchObject({ code: 'AGENT_ID_IMMUTABLE' });

    const result = await rt.deleteAgent('my-bot');
    expect(result.disabled).toBe(false);
    expect(await repos.agents.get('my-bot')).toBeUndefined();
    repos.close();
  });

  it('停用 agent 不能新建会话', async () => {
    const { repos, rt } = runtime();
    await rt.initialize([{ ...baseAgent }]);
    await rt.deleteAgent('claude');
    await expect(rt.start({ agentId: 'claude' })).rejects.toMatchObject({ code: 'AGENT_DISABLED' });
    repos.close();
  });

  it('rescanBuiltinAgents 幂等新增内置 Agent、刷新版本且保留停用与自定义项，不静默覆盖同 ID 自定义项 (#33)', async () => {
    const { repos, rt } = runtime();
    const antigravity: AgentConfig = {
      id: 'antigravity',
      name: 'Google Antigravity',
      command: '/opt/homebrew/bin/agy',
      args: ['acp'],
      protocol: 'acp',
      env: {},
      permissionMode: 'full-trust',
      timeout: 600,
      capabilities: { pause: false, resume: true },
      builtin: true,
      version: '1.5.17'
    };
    const kimi: AgentConfig = {
      id: 'kimi',
      name: 'Kimi',
      command: 'kimi',
      args: ['acp'],
      protocol: 'acp',
      env: {},
      permissionMode: 'full-trust',
      timeout: 600,
      capabilities: { pause: false, resume: true },
      builtin: true,
      version: '0.9.0'
    };

    await rt.initialize([{ ...baseAgent, version: '1.0' }]);
    await rt.deleteAgent('claude'); // 停用内置 claude
    await rt.createAgent({ id: 'kimi', name: 'My Custom Kimi', command: '/usr/local/bin/kimi-custom', args: ['--custom'] });

    // 首次热重扫：发现新安装的 antigravity、刷新 claude 版本但保持停用、报告 kimi 自定义冲突且不覆盖
    const first = await rt.rescanBuiltinAgents([
      { ...baseAgent, version: '2.0' },
      antigravity,
      kimi
    ]);
    expect(first.added.map(a => a.id)).toEqual(['antigravity']);
    expect(first.updated.map(a => a.id)).toEqual(['claude']);
    expect(first.conflicts).toHaveLength(1);
    expect(first.conflicts[0]).toMatchObject({
      id: 'kimi',
      builtinName: 'Kimi',
      existingName: 'My Custom Kimi'
    });

    // 验证数据库状态
    const savedAgy = await repos.agents.get('antigravity');
    expect(savedAgy).toMatchObject({ id: 'antigravity', builtin: true, disabled: false, args: ['acp'] });
    const savedClaude = await repos.agents.get('claude');
    expect(savedClaude).toMatchObject({ id: 'claude', version: '2.0', disabled: true });
    const savedKimi = await repos.agents.get('kimi');
    expect(savedKimi).toMatchObject({ id: 'kimi', name: 'My Custom Kimi', builtin: false, command: '/usr/local/bin/kimi-custom' });

    // 幂等二次扫描：无重复新增或更新
    const second = await rt.rescanBuiltinAgents([
      { ...baseAgent, version: '2.0' },
      antigravity,
      kimi
    ]);
    expect(second.added).toEqual([]);
    expect(second.updated).toEqual([]);
    expect(second.conflicts).toHaveLength(1);
    repos.close();
  });

  it('分层保存内置 defaultEnv 与用户 userEnv，重启与 rescan 不丢失且同名 key 可覆盖与恢复 (#70)', async () => {
    const { repos, rt } = runtime();
    const discoveredV1: AgentConfig = {
      ...baseAgent,
      id: 'antigravity',
      name: 'Google Antigravity',
      command: '/opt/homebrew/bin/agy',
      args: ['acp'],
      env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '1', BUILTIN_FLAG: 'v1' },
      version: '1.5.17'
    };

    // 1. 首次启动发现内置 Agent：默认 env 落入 defaultEnv 与有效 env
    await rt.initialize([discoveredV1]);
    const initial = await repos.agents.get('antigravity');
    expect(initial?.defaultEnv).toEqual({ AGY_CLI_AUTO_COMPACT_OVERRIDE: '1', BUILTIN_FLAG: 'v1' });
    expect(initial?.userEnv).toBeUndefined();
    expect(initial?.env).toEqual({ AGY_CLI_AUTO_COMPACT_OVERRIDE: '1', BUILTIN_FLAG: 'v1' });

    // 2. 用户在设置页添加代理并覆盖内置默认 key
    const saved = await rt.updateAgent('antigravity', {
      ...initial!,
      userEnv: {
        ' HTTP_PROXY ': 'http://127.0.0.1:7890',
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        NO_PROXY: 'localhost,127.0.0.1',
        AGY_CLI_AUTO_COMPACT_OVERRIDE: '0'
      }
    });
    expect(saved.defaultEnv).toEqual({ AGY_CLI_AUTO_COMPACT_OVERRIDE: '1', BUILTIN_FLAG: 'v1' });
    expect(saved.userEnv).toEqual({
      HTTP_PROXY: 'http://127.0.0.1:7890',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      NO_PROXY: 'localhost,127.0.0.1',
      AGY_CLI_AUTO_COMPACT_OVERRIDE: '0'
    });
    expect(saved.env).toEqual({
      AGY_CLI_AUTO_COMPACT_OVERRIDE: '0',
      BUILTIN_FLAG: 'v1',
      HTTP_PROXY: 'http://127.0.0.1:7890',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      NO_PROXY: 'localhost,127.0.0.1'
    });

    // 3. 触发 rescan 且内置默认 env 升级变更：新默认项自动合并，用户 env 完整保留
    const discoveredV2: AgentConfig = {
      ...discoveredV1,
      version: '1.6.0',
      env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '1', BUILTIN_FLAG: 'v2', BUILTIN_NEW: 'yes' }
    };
    const rescanned = await rt.rescanBuiltinAgents([discoveredV2]);
    expect(rescanned.updated.map(a => a.id)).toEqual(['antigravity']);
    const afterRescan = await repos.agents.get('antigravity');
    expect(afterRescan?.version).toBe('1.6.0');
    expect(afterRescan?.defaultEnv).toEqual({ AGY_CLI_AUTO_COMPACT_OVERRIDE: '1', BUILTIN_FLAG: 'v2', BUILTIN_NEW: 'yes' });
    expect(afterRescan?.userEnv).toEqual(saved.userEnv);
    expect(afterRescan?.env).toEqual({
      AGY_CLI_AUTO_COMPACT_OVERRIDE: '0',
      BUILTIN_FLAG: 'v2',
      BUILTIN_NEW: 'yes',
      HTTP_PROXY: 'http://127.0.0.1:7890',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      NO_PROXY: 'localhost,127.0.0.1'
    });

    // 4. 模拟重启（再次 initialize）：用户 env 与内置默认继续保持分层与有效合并
    await rt.initialize([discoveredV2]);
    const afterRestart = await repos.agents.get('antigravity');
    expect(afterRestart?.userEnv).toEqual(saved.userEnv);
    expect(afterRestart?.env).toEqual(afterRescan?.env);

    // 5. 删除用户对 AGY_CLI_AUTO_COMPACT_OVERRIDE 的覆盖后，自动恢复内置默认值 '1'
    const cleared = await rt.updateAgent('antigravity', {
      ...afterRestart!,
      userEnv: { HTTP_PROXY: 'http://127.0.0.1:7890' }
    });
    expect(cleared.userEnv).toEqual({ HTTP_PROXY: 'http://127.0.0.1:7890' });
    expect(cleared.env).toEqual({
      AGY_CLI_AUTO_COMPACT_OVERRIDE: '1',
      BUILTIN_FLAG: 'v2',
      BUILTIN_NEW: 'yes',
      HTTP_PROXY: 'http://127.0.0.1:7890'
    });

    // 6. 非法环境变量名与空字符值返回 400 INVALID_AGENT_CONFIG
    await expect(rt.updateAgent('antigravity', {
      ...cleared,
      userEnv: { 'BAD-NAME': '1' }
    })).rejects.toMatchObject({ code: 'INVALID_AGENT_CONFIG', statusCode: 400 });
    await expect(rt.createAgent({
      id: 'bad-env-bot',
      name: 'Bad Env',
      command: 'echo',
      env: { GOOD_KEY: 'has\0nul' }
    })).rejects.toMatchObject({ code: 'INVALID_AGENT_CONFIG', statusCode: 400 });

    repos.close();
  });

  it('持久化与归一化 extraModels，在 rescan 与重启后保留，并支持单条幂等追加与清空 (#73)', async () => {
    const { repos, rt } = runtime();
    await rt.initialize([{ ...baseAgent, version: '1.0' }]);

    // 1. 内置 Agent 通过 updateAgent 保存 extraModels（自动 trim + 去空 + 保序去重）
    const current = (await repos.agents.get('claude'))!;
    const saved = await rt.updateAgent('claude', {
      ...current,
      extraModels: ['  provider-a/model-x ', '', 'provider-b/model-y', 'provider-a/model-x']
    });
    expect(saved.extraModels).toEqual(['provider-a/model-x', 'provider-b/model-y']);

    // 2. 通过 addAgentExtraModel 幂等追加单条模型（不破坏既有配置）
    const appended = await rt.addAgentExtraModel('claude', '  provider-c/model-z  ');
    expect(appended.extraModels).toEqual(['provider-a/model-x', 'provider-b/model-y', 'provider-c/model-z']);
    const deduped = await rt.addAgentExtraModel('claude', 'provider-a/model-x');
    expect(deduped.extraModels).toEqual(['provider-a/model-x', 'provider-b/model-y', 'provider-c/model-z']);

    // 3. 热重扫（版本升级）与重启（再次 initialize）后 extraModels 完整保留
    const rescanned = await rt.rescanBuiltinAgents([{ ...baseAgent, version: '2.0' }]);
    expect(rescanned.updated.map(a => a.id)).toEqual(['claude']);
    expect((await repos.agents.get('claude'))?.extraModels).toEqual([
      'provider-a/model-x',
      'provider-b/model-y',
      'provider-c/model-z'
    ]);
    await rt.initialize([{ ...baseAgent, version: '2.1' }]);
    expect((await repos.agents.get('claude'))?.extraModels).toEqual([
      'provider-a/model-x',
      'provider-b/model-y',
      'provider-c/model-z'
    ]);

    // 4. 清空 extraModels 后不再保留空数组
    const latest = (await repos.agents.get('claude'))!;
    const cleared = await rt.updateAgent('claude', { ...latest, extraModels: [] });
    expect(cleared.extraModels).toBeUndefined();

    // 5. 自定义 Agent 创建时支持 extraModels，非法控制字符返回 400
    const custom = await rt.createAgent({
      id: 'gateway-bot',
      name: 'Gateway Bot',
      command: 'echo',
      extraModels: ['gw/alpha', 'gw/beta', 'gw/alpha']
    });
    expect(custom.extraModels).toEqual(['gw/alpha', 'gw/beta']);
    await expect(rt.addAgentExtraModel('claude', '')).rejects.toMatchObject({ code: 'INVALID_MODEL', statusCode: 400 });
    await expect(rt.addAgentExtraModel('claude', 'bad\0id')).rejects.toMatchObject({ code: 'INVALID_MODEL', statusCode: 400 });
    await expect(rt.updateAgent('claude', { ...cleared, extraModels: ['bad\nid'] })).rejects.toMatchObject({ code: 'INVALID_AGENT_CONFIG', statusCode: 400 });

    repos.close();
  });

  it('updateAgent 校验默认 model、允许清空与 extraModels/切换网关放行，并拒绝控制字符与已验证目录外的失效模型 (Issue #150)', async () => {
    const repos = createRepositories(':memory:');
    let verifiedModels: string[] | undefined = ['DeepSeek-V4.1-Flash-1214', 'claude-sonnet-4-5'];
    const rt = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: () => ({ start: async () => {}, send: async () => {}, interrupt: async () => {}, resume: async () => {}, stop: async () => {} }),
      getVerifiedAgentModels: () => verifiedModels
    });
    await rt.initialize([{ ...baseAgent, model: 'ep-20261105140024-gtp8b' }]);
    const current = (await repos.agents.get('claude'))!;
    expect(current.model).toBe('ep-20261105140024-gtp8b');

    // 1. 当已存在可信探测目录且不在 extraModels 中时，拒绝把失效模型写回配置
    await expect(rt.updateAgent('claude', { ...current, model: 'ep-20261105140024-gtp8b' })).rejects.toMatchObject({
      code: 'INVALID_MODEL',
      statusCode: 400
    });

    // 2. 允许传空串、纯空白、null 或省略 model 显式清空持久化默认值
    const clearedEmpty = await rt.updateAgent('claude', { ...current, model: '   ' });
    expect(clearedEmpty.model).toBeUndefined();
    expect((await repos.agents.get('claude'))?.model).toBeUndefined();

    // 3. 保存可用列表中的模型成功（自动 trim）
    const validSaved = await rt.updateAgent('claude', { ...clearedEmpty, model: '  DeepSeek-V4.1-Flash-1214  ' });
    expect(validSaved.model).toBe('DeepSeek-V4.1-Flash-1214');

    // 4. 传 null 同样清空
    const clearedNull = await rt.updateAgent('claude', { ...validSaved, model: null });
    expect(clearedNull.model).toBeUndefined();

    // 5. 不在探测目录但已登记在 extraModels 中的合法自定义中转模型允许保存
    const viaExtra = await rt.updateAgent('claude', {
      ...clearedNull,
      model: 'custom-gw/my-model',
      extraModels: ['custom-gw/my-model']
    });
    expect(viaExtra.model).toBe('custom-gw/my-model');

    // 6. 同时修改网关环境变量时，不拿旧网关目录误伤新模型
    const switchedGateway = await rt.updateAgent('claude', {
      ...viaExtra,
      extraModels: [],
      model: 'brand-new-gateway-model',
      userEnv: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4219/' }
    });
    expect(switchedGateway.model).toBe('brand-new-gateway-model');

    // 7. 当尚未探测出目录（verifiedModels === undefined）时，不误伤用户主动填写的模型
    verifiedModels = undefined;
    const unprobed = await rt.updateAgent('claude', { ...switchedGateway, model: 'manual-unprobed-model' });
    expect(unprobed.model).toBe('manual-unprobed-model');

    // 8. 含控制字符的默认模型 ID 必须返回 400 INVALID_AGENT_CONFIG
    await expect(rt.updateAgent('claude', { ...unprobed, model: 'bad\nmodel' })).rejects.toMatchObject({
      code: 'INVALID_AGENT_CONFIG',
      statusCode: 400
    });

    repos.close();
  });

  it('model_fallback 仅当回退的是持久化 agent.model 时回写或清空全局配置，绝不污染全局默认或被 SSH 会话误改 (Issue #150)', async () => {
    const repos = createRepositories(':memory:');
    let emitEvent!: (event: any) => void;
    const changedAgentIds: string[] = [];
    const rt = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_agent, _protocol, onEvent) => {
        emitEvent = onEvent;
        return {
          start: async () => {},
          send: async () => {
            onEvent({ type: 'text', data: { text: 'ok' } });
            onEvent({ type: 'completed', data: { stopReason: 'end_turn' } });
          },
          interrupt: async () => {},
          resume: async () => {},
          stop: async () => {}
        };
      },
      onAgentConfigChanged: agentId => changedAgentIds.push(agentId)
    });

    // 场景 A：agent.model 失效，回退到可用模型 DeepSeek-V4.1-Flash-1214 并回写持久化
    await rt.initialize([{ ...baseAgent, model: 'ep-20261105140024-gtp8b' }]);
    const sesA = await rt.start({ agentId: 'claude' });
    emitEvent({
      type: 'status',
      data: {
        state: 'model_fallback',
        rejectedModel: 'ep-20261105140024-gtp8b',
        fallbackModel: 'DeepSeek-V4.1-Flash-1214',
        message: 'fallback to DeepSeek'
      }
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect((await repos.sessions.get(sesA.id))?.model).toBe('DeepSeek-V4.1-Flash-1214');
    expect((await repos.agents.get('claude'))?.model).toBe('DeepSeek-V4.1-Flash-1214');
    expect(changedAgentIds).toEqual(['claude']);

    // 场景 B：单条会话临时指定了无效 session.model，触发回退时绝不能覆盖合法的全局 agent.model
    const sesB = await rt.start({ agentId: 'claude', model: 'temp-bad-session-model' });
    emitEvent({
      type: 'status',
      data: {
        state: 'model_fallback',
        rejectedModel: 'temp-bad-session-model',
        fallbackModel: null,
        message: 'fallback session only'
      }
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect((await repos.sessions.get(sesB.id))?.model ?? undefined).toBeUndefined();
    expect((await repos.agents.get('claude'))?.model).toBe('DeepSeek-V4.1-Flash-1214');
    expect(changedAgentIds).toEqual(['claude']);

    // 场景 C：远端 SSH 会话回退绝不能覆盖本机全局 agent.model
    const sesSsh = await rt.start({ agentId: 'claude', sshHost: 'remote-dev' });
    emitEvent({
      type: 'status',
      data: {
        state: 'model_fallback',
        rejectedModel: 'DeepSeek-V4.1-Flash-1214',
        fallbackModel: null,
        message: 'remote ssh fallback'
      }
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect((await repos.agents.get('claude'))?.model).toBe('DeepSeek-V4.1-Flash-1214');
    expect(changedAgentIds).toEqual(['claude']);

    // 场景 D：本地持久化 agent.model 无可替代回退（fallbackModel: null）时，自动清空 agent.model
    const sesD = await rt.start({ agentId: 'claude' });
    emitEvent({
      type: 'status',
      data: {
        state: 'model_fallback',
        rejectedModel: 'DeepSeek-V4.1-Flash-1214',
        fallbackModel: null,
        message: 'clear stale default'
      }
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect((await repos.sessions.get(sesD.id))?.model ?? undefined).toBeUndefined();
    expect((await repos.agents.get('claude'))?.model).toBeUndefined();
    expect(changedAgentIds).toEqual(['claude', 'claude']);

    // 下一次新建会话自动继承 undefined（运行时默认），不再撞旧模型
    const sesNext = await rt.start({ agentId: 'claude' });
    expect(sesNext.model ?? undefined).toBeUndefined();

    await rt.shutdown();
    repos.close();
  });

  it('updateAgent 与 setModel 将已通告的可读 ID 对齐到原始 dsh opaque wire 值，校验失败文案不泄露 JSON 数组', async () => {
    const DSH_FLASH = '["magpie","workbuddy/deepseek-v4.1-flash"]';
    const DSH_GLM = '["magpie","workbuddy/glm-5.4"]';
    const setModelCalls: string[] = [];
    const repos = createRepositories(':memory:');
    const rt = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      getVerifiedAgentModels: () => [DSH_FLASH, DSH_GLM],
      driverFactory: () => {
        let currentModel = DSH_FLASH;
        return {
          start: async () => {},
          send: async () => {},
          interrupt: async () => {},
          resume: async () => {},
          stop: async () => {},
          getCurrentModel: () => currentModel,
          getConfigOptions: () => [{
            id: 'model',
            category: 'model',
            currentValue: currentModel,
            options: [
              { value: DSH_FLASH, name: 'DeepSeek V4.1 Flash · WorkBuddy' },
              { value: DSH_GLM, name: 'GLM-5.4' }
            ]
          }],
          setModel: async (next: string) => {
            setModelCalls.push(next);
            currentModel = next;
          }
        };
      }
    });

    const dsh = await rt.createAgent({ id: 'dsh', name: 'DeepSeek Harness', command: 'dsh-acp' });
    // 传入可读 displayId -> updateAgent 对齐并落库为原始 wire 值
    const updated = await rt.updateAgent('dsh', { ...dsh, model: 'magpie/workbuddy/deepseek-v4.1-flash' });
    expect(updated.model).toBe(DSH_FLASH);

    // 传入不存在的模型 -> 400 报错且文案中展示可读 ID 而非原始 JSON 数组
    await expect(
      rt.updateAgent('dsh', { ...updated, model: 'magpie/workbuddy/nonexistent' })
    ).rejects.toMatchObject({
      code: 'INVALID_MODEL',
      statusCode: 400,
      message: expect.stringContaining('magpie/workbuddy/deepseek-v4.1-flash')
    });

    // setModel 传入可读 ID -> 底层 driver 收到并持久化原始 wire 值
    const ses = await rt.start({ agentId: 'dsh' });
    const switched = await rt.setModel(ses.id, 'magpie/workbuddy/glm-5.4');
    expect(setModelCalls).toEqual([DSH_GLM]);
    expect(switched.model).toBe(DSH_GLM);

    await rt.shutdown();
    repos.close();
  });

  it('persists, clears, validates modelTimeout/toolTimeout, preserves on rescan, and syncs live drivers (Issue #193)', async () => {
    const repos = createRepositories(':memory:');
    const timeoutUpdates: Array<{ timeout: number; modelTimeout?: number; toolTimeout?: number }> = [];
    const rt = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: () => ({
        start: async () => {},
        send: async () => {},
        interrupt: async () => {},
        resume: async () => {},
        stop: async () => {},
        updateTimeouts: next => { timeoutUpdates.push(next); }
      })
    });

    await rt.initialize([{ ...baseAgent, version: '1.0' }]);
    const session = await rt.start({ agentId: 'claude' });
    expect(session.agentId).toBe('claude');

    // 1. 内置 Agent 保存自定义 modelTimeout / toolTimeout，并同步推送至在线驱动
    const saved = await rt.updateAgent('claude', {
      ...(await repos.agents.get('claude'))!,
      modelTimeout: 1200,
      toolTimeout: 3600
    });
    expect(saved.modelTimeout).toBe(1200);
    expect(saved.toolTimeout).toBe(3600);
    expect(timeoutUpdates).toEqual([{ timeout: 600, modelTimeout: 1200, toolTimeout: 3600 }]);

    // 2. 重启 / 重扫内置 Agent 时保留用户超时覆写
    const rescanned = mergeDiscoveredAgent(saved, { ...baseAgent, version: '2.0' });
    expect(rescanned.modelTimeout).toBe(1200);
    expect(rescanned.toolTimeout).toBe(3600);
    expect(rescanned.version).toBe('2.0');

    // 3. 支持通过 null 或省略清空超时覆写并恢复自动策略
    const cleared = await rt.updateAgent('claude', {
      ...saved,
      modelTimeout: null,
      toolTimeout: null
    });
    expect(cleared.modelTimeout).toBeUndefined();
    expect(cleared.toolTimeout).toBeUndefined();
    expect(timeoutUpdates.at(-1)).toEqual({ timeout: 600, modelTimeout: undefined, toolTimeout: undefined });

    // 4. 非法下界 / 上界 / 非整数均返回 400 INVALID_AGENT_CONFIG
    await expect(rt.updateAgent('claude', { ...cleared, modelTimeout: 10 })).rejects.toMatchObject({
      code: 'INVALID_AGENT_CONFIG',
      statusCode: 400
    });
    await expect(rt.updateAgent('claude', { ...cleared, toolTimeout: 100_000 })).rejects.toMatchObject({
      code: 'INVALID_AGENT_CONFIG',
      statusCode: 400
    });
    await expect(rt.updateAgent('claude', { ...cleared, modelTimeout: 600.5 })).rejects.toMatchObject({
      code: 'INVALID_AGENT_CONFIG',
      statusCode: 400
    });

    // 5. 自定义 Agent 创建时直接携带 modelTimeout / toolTimeout 并落库
    const custom = await rt.createAgent({
      id: 'slow-reasoner',
      name: 'Slow Reasoner',
      command: 'slow-cli',
      modelTimeout: 1800,
      toolTimeout: 7200
    });
    expect(custom.modelTimeout).toBe(1800);
    expect(custom.toolTimeout).toBe(7200);
    const reloaded = await repos.agents.get('slow-reasoner');
    expect(reloaded?.modelTimeout).toBe(1800);
    expect(reloaded?.toolTimeout).toBe(7200);

    await rt.shutdown();
    repos.close();
  });
});
