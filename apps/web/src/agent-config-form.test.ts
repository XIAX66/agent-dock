import { describe, expect, it } from 'vitest';
import {
  agentToDraft,
  canSave,
  createEnvEntry,
  detectKnownCliLaunchHint,
  draftToPayload,
  entriesToEnvRecord,
  evaluateAgentModelAvailability,
  formatAgentArgs,
  formatDotenvText,
  formatExtraModelsText,
  isSensitiveAgentEnvKey,
  mergeExtraModelsInput,
  nameToId,
  newAgentDraft,
  parseAgentArgs,
  parseAgentTimeoutInput,
  parseDotenvText,
  resolveAgentTimeoutDefaults,
  uniqueAgentId,
  updateAgentPayload,
  validateAgentModel,
  validateAgentTimeoutField,
  validateDraft,
  validateEnvEntries,
  validateExtraModels
} from './agent-config-form.js';
import type { Agent } from './api.js';

describe('agentToDraft / newAgentDraft', () => {
  it('空模板自带真实具体超时推荐值，其余基础项为空', () => {
    expect(newAgentDraft()).toEqual({
      name: '',
      command: '',
      args: '',
      cwd: '',
      model: '',
      envEntries: [],
      extraModels: [],
      modelTimeout: '600',
      modelTimeoutCustom: false,
      toolTimeout: '1800',
      toolTimeoutCustom: false
    });
  });

  it('回填可编辑字段与用户层环境变量（内置默认项不混入用户草稿）', () => {
    const draft = agentToDraft({
      id: 'antigravity',
      name: 'Google Antigravity',
      command: '/opt/homebrew/bin/agy',
      cwd: '/tmp/work',
      args: ['acp', '--flag', 'a b'],
      protocol: 'acp',
      defaultEnv: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '1' },
      userEnv: { HTTP_PROXY: 'http://127.0.0.1:7890' },
      env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '1', HTTP_PROXY: 'http://127.0.0.1:7890' },
      permissionMode: 'full-trust',
      timeout: 42,
      capabilities: { pause: true, resume: false },
      builtin: true,
      extraModels: ['m1']
    });
    expect(draft.name).toBe('Google Antigravity');
    expect(draft.command).toBe('/opt/homebrew/bin/agy');
    expect(draft.args).toBe('acp --flag "a b"');
    expect(draft.cwd).toBe('/tmp/work');
    expect(draft.envEntries?.map(({ key, value }) => ({ key, value }))).toEqual([
      { key: 'HTTP_PROXY', value: 'http://127.0.0.1:7890' }
    ]);
    expect(draft.extraModels).toEqual(['m1']);
  });

  it('兼容旧版无 userEnv 的内置 Agent：从 env 推导非默认项回填', () => {
    const draft = agentToDraft({
      id: 'x',
      name: 'X',
      command: '/bin/x',
      cwd: '/tmp/work',
      args: [],
      protocol: 'acp',
      env: { A: '1' },
      permissionMode: 'full-trust',
      timeout: 42,
      capabilities: { pause: true, resume: false },
      builtin: true
    });
    expect(draft.envEntries?.map(({ key, value }) => ({ key, value }))).toEqual([{ key: 'A', value: '1' }]);
  });
});

describe('nameToId', () => {
  it('转小写、把非字母数字压成连字符、去掉首尾连字符', () => {
    expect(nameToId('DeepSeek Harness')).toBe('deepseek-harness');
    expect(nameToId('  My  Bot__1  ')).toBe('my-bot-1');
    expect(nameToId('Claude Code (v2)')).toBe('claude-code-v2');
  });

  it('压不出合法 id 的名称返回空串，交给调用方兜底', () => {
    // 纯中文名压完是空串——不能拿它当 id，否则 idPattern 通不过。
    expect(nameToId('深度求索')).toBe('');
    expect(nameToId('---')).toBe('');
    expect(nameToId('')).toBe('');
  });

  it('派生结果一定满足 idPattern（有字符时）', () => {
    for (const name of ['A', 'a b', '9x', 'x-9', 'UPPER_case-Mix']) {
      const id = nameToId(name);
      if (id) expect(id).toMatch(/^[a-z0-9][a-z0-9-_]*$/);
    }
  });
});

describe('uniqueAgentId', () => {
  it('不冲突时直接用派生 id', () => {
    expect(uniqueAgentId('DeepSeek Harness', ['codex', 'claude'])).toBe('deepseek-harness');
  });

  it('冲突时依次加后缀，不静默顶掉同名的另一个 Agent', () => {
    expect(uniqueAgentId('DeepSeek Harness', ['deepseek-harness'])).toBe('deepseek-harness-2');
    expect(uniqueAgentId('DeepSeek Harness', ['deepseek-harness', 'deepseek-harness-2'])).toBe('deepseek-harness-3');
  });

  it('名称压不出 id 时兜底成 agent / agent-2', () => {
    expect(uniqueAgentId('深度求索', [])).toBe('agent');
    expect(uniqueAgentId('深度求索', ['agent'])).toBe('agent-2');
  });
});

describe('validateDraft & validateEnvEntries', () => {
  it('名称与启动命令齐了就能存，工作目录与空环境变量行允许留空', () => {
    const draft = { name: 'B', command: 'bot', cwd: '', envEntries: [createEnvEntry('', '')] };
    expect(validateDraft(draft)).toEqual([]);
    expect(canSave(draft)).toBe(true);
  });

  it('拒绝空名称与空启动命令', () => {
    const fields = validateDraft({ name: '   ', command: '', cwd: '' }).map(error => error.field);
    expect(fields).toEqual(['name', 'command']);
    expect(canSave({ name: '', command: 'bot', cwd: '' })).toBe(false);
  });

  it('内置 Agent 仅校验环境变量，并正确拦截非法名、重复名与 NUL 值，允许大小写区分与空值', () => {
    // 大小写区分（HTTP_PROXY 与 http_proxy 可共存）与空值（清空继承代理）均合法
    expect(validateEnvEntries([
      createEnvEntry(' HTTP_PROXY ', 'http://127.0.0.1:7890'),
      createEnvEntry('http_proxy', ''),
      createEnvEntry('NO_PROXY', 'localhost,127.0.0.1')
    ])).toEqual([]);

    const errs = validateEnvEntries([
      createEnvEntry('', 'orphan-value'),
      createEnvEntry('1BAD', 'x'),
      createEnvEntry('HTTP-PROXY', 'x'),
      createEnvEntry('DUP_KEY', '1'),
      createEnvEntry(' DUP_KEY ', '2'),
      createEnvEntry('NUL_KEY', 'a\0b')
    ]);
    expect(errs.map(e => ({ index: e.index, field: e.field }))).toEqual([
      { index: 0, field: 'key' },
      { index: 1, field: 'key' },
      { index: 2, field: 'key' },
      { index: 4, field: 'key' },
      { index: 5, field: 'value' }
    ]);

    expect(canSave({ name: '', command: '', cwd: '', envEntries: [createEnvEntry('HTTP_PROXY', 'http://127.0.0.1:7890')] }, { builtin: true })).toBe(true);
    expect(canSave({ name: '', command: '', cwd: '', envEntries: [createEnvEntry('BAD-KEY', '1')] }, { builtin: true })).toBe(false);
    expect(canSave({ name: 'B', command: 'b', cwd: '' }, { dotenvErrors: [{ line: 1, message: 'err' }] })).toBe(false);
  });

  it('只 trim 环境变量名并原样保留值首尾空白，同时识别敏感 key', () => {
    expect(entriesToEnvRecord([
      createEnvEntry('  HTTP_PROXY  ', '  http://127.0.0.1:7890  '),
      createEnvEntry('NO_PROXY', '   '),
      createEnvEntry('', '')
    ])).toEqual({
      HTTP_PROXY: '  http://127.0.0.1:7890  ',
      NO_PROXY: '   '
    });

    expect(isSensitiveAgentEnvKey('OPENAI_API_KEY')).toBe(true);
    expect(isSensitiveAgentEnvKey('ANTHROPIC_AUTH_TOKEN')).toBe(true);
    expect(isSensitiveAgentEnvKey('CLIENT_SECRET')).toBe(true);
    expect(isSensitiveAgentEnvKey('PROXY_PASSWORD')).toBe(true);
    expect(isSensitiveAgentEnvKey('HTTP_PROXY')).toBe(false);
  });
});

describe('parseDotenvText & formatDotenvText', () => {
  it('往返解析 .env 文本（支持注释、空行、export 前缀、引号转义与含等号的值）', () => {
    const parsed = parseDotenvText([
      '# Proxy isolation',
      '',
      'export HTTP_PROXY=http://127.0.0.1:7890',
      'HTTPS_PROXY="http://127.0.0.1:7890"',
      "NO_PROXY='localhost,127.0.0.1'",
      'EMPTY_VAR=',
      'BASE64_TOKEN=abc==def=',
      'QUOTED_VAL="line1\\nline2 \\"quoted\\""'
    ].join('\n'));
    expect(parsed.errors).toEqual([]);
    expect(parsed.entries.map(({ key, value }) => [key, value])).toEqual([
      ['HTTP_PROXY', 'http://127.0.0.1:7890'],
      ['HTTPS_PROXY', 'http://127.0.0.1:7890'],
      ['NO_PROXY', 'localhost,127.0.0.1'],
      ['EMPTY_VAR', ''],
      ['BASE64_TOKEN', 'abc==def='],
      ['QUOTED_VAL', 'line1\nline2 "quoted"']
    ]);

    const formatted = formatDotenvText(parsed.entries);
    const roundtrip = parseDotenvText(formatted);
    expect(roundtrip.errors).toEqual([]);
    expect(roundtrip.entries.map(({ key, value }) => [key, value])).toEqual(
      parsed.entries.map(({ key, value }) => [key, value])
    );
  });

  it('精确报告缺少等号、非法变量名与重复变量名所在行号', () => {
    const parsed = parseDotenvText([
      'HTTP_PROXY=http://127.0.0.1:7890',
      'INVALID_LINE_NO_EQUALS',
      '123_BAD=value',
      'HTTP_PROXY=http://127.0.0.1:8080'
    ].join('\n'));
    expect(parsed.errors.map(err => err.line)).toEqual([2, 3, 4]);
  });
});

describe('draftToPayload & updateAgentPayload', () => {
  it('只下发必填与已填字段，工作目录与空环境变量省略', () => {
    const payload = draftToPayload({ name: ' B ', command: ' /bin/b ', cwd: '   ' }) as any;
    expect(payload).toEqual({ name: 'B', command: '/bin/b' });
    // 空串不能写成一个真实的空路径——省略即「跟随会话 cwd」。
    expect('cwd' in payload).toBe(false);
    expect('env' in payload).toBe(false);
  });

  it('工作目录与环境变量有值时下发（目录与变量名去空白，值原样保留）', () => {
    expect(draftToPayload({
      name: 'B',
      command: 'b',
      cwd: ' /tmp/w ',
      envEntries: [createEnvEntry(' HTTP_PROXY ', ' http://127.0.0.1:7890 ')]
    })).toEqual({
      name: 'B',
      command: 'b',
      cwd: '/tmp/w',
      env: { HTTP_PROXY: ' http://127.0.0.1:7890 ' },
      userEnv: { HTTP_PROXY: ' http://127.0.0.1:7890 ' }
    });
  });

  it('不再下发已从表单移除的字段；args 留空时省略，填写时按数组下发', () => {
    const payload = draftToPayload({ name: 'B', command: 'b', args: '   ', cwd: '' }) as any;
    // 未填 args 与 env 时省略对应键，走服务端 schema 默认值。
    for (const key of ['args', 'protocol', 'env', 'userEnv', 'systemPrompt', 'timeout', 'permissionMode', 'extraModels', 'model', 'reasoningEffort', 'capabilities']) {
      expect(key in payload).toBe(false);
    }

    const withArgs = draftToPayload({ name: 'Agy', command: 'agy', args: 'acp --profile "my work"', cwd: '' });
    expect(withArgs).toEqual({ name: 'Agy', command: 'agy', args: ['acp', '--profile', 'my work'] });
  });

  it('updateAgentPayload 更新内置 Agent 时完整保留扫描字段与 defaultEnv，并合并 userEnv', () => {
    const builtin: Agent = {
      id: 'antigravity',
      name: 'Google Antigravity',
      command: '/opt/homebrew/bin/agy',
      args: ['acp'],
      protocol: 'acp',
      version: '1.5.17',
      cwd: '/Users/test',
      idleTimeoutMs: 900_000,
      authErrorPattern: 'UNAUTHENTICATED',
      defaultEnv: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '1' },
      env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '1' },
      permissionMode: 'full-trust',
      timeout: 600,
      capabilities: { pause: false, resume: true },
      builtin: true
    };
    const payload = updateAgentPayload(builtin, {
      name: 'ignored',
      command: 'ignored',
      cwd: '',
      envEntries: [
        createEnvEntry('HTTP_PROXY', 'http://127.0.0.1:7890'),
        createEnvEntry('AGY_CLI_AUTO_COMPACT_OVERRIDE', '0')
      ]
    });
    expect(payload).toMatchObject({
      id: 'antigravity',
      name: 'Google Antigravity',
      command: '/opt/homebrew/bin/agy',
      args: ['acp'],
      protocol: 'acp',
      version: '1.5.17',
      idleTimeoutMs: 900_000,
      authErrorPattern: 'UNAUTHENTICATED',
      defaultEnv: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '1' },
      userEnv: {
        HTTP_PROXY: 'http://127.0.0.1:7890',
        AGY_CLI_AUTO_COMPACT_OVERRIDE: '0'
      },
      env: {
        AGY_CLI_AUTO_COMPACT_OVERRIDE: '0',
        HTTP_PROXY: 'http://127.0.0.1:7890'
      }
    });
  });

  it('updateAgentPayload 更新自定义 Agent 时携带 id 并支持清空历史 env', () => {
    const custom: Agent = {
      id: 'my-bot',
      name: 'My Bot',
      command: '/usr/local/bin/bot',
      args: ['--old'],
      protocol: 'acp',
      engine: 'herder',
      env: { OLD_KEY: '1' },
      userEnv: { OLD_KEY: '1' },
      permissionMode: 'full-trust',
      timeout: 600,
      capabilities: { pause: false, resume: true },
      builtin: false
    };
    const payload = updateAgentPayload(custom, {
      name: 'My Bot v2',
      command: '/usr/local/bin/bot2',
      args: '--acp',
      cwd: '',
      envEntries: []
    });
    expect(payload).toMatchObject({
      id: 'my-bot',
      name: 'My Bot v2',
      command: '/usr/local/bin/bot2',
      args: ['--acp'],
      engine: 'herder',
      userEnv: {},
      env: {}
    });
  });

  it('extraModels 合并去重、批量粘贴、内置/自定义保存与清空 (#73)', () => {
    const merged = mergeExtraModelsInput(
      ['provider-a/model-x'],
      'provider-a/model-x, provider-b/model-y\nprovider-c/model-z；provider-b/model-y'
    );
    expect(merged).toEqual({
      models: ['provider-a/model-x', 'provider-b/model-y', 'provider-c/model-z'],
      added: ['provider-b/model-y', 'provider-c/model-z'],
      duplicates: ['provider-a/model-x']
    });
    expect(formatExtraModelsText(merged.models)).toBe('provider-a/model-x\nprovider-b/model-y\nprovider-c/model-z');
    expect(validateExtraModels(['ok-model'])).toBeUndefined();
    expect(validateExtraModels(['bad\0model'])).toBeTruthy();

    const created = draftToPayload({
      name: 'Gateway Claude',
      command: 'claude',
      cwd: '',
      extraModels: ['  provider-a/model-x ', 'provider-b/model-y', 'provider-a/model-x']
    });
    expect(created).toEqual({
      name: 'Gateway Claude',
      command: 'claude',
      extraModels: ['provider-a/model-x', 'provider-b/model-y']
    });

    const builtin: Agent = {
      id: 'claude',
      name: 'Claude Code',
      command: '/usr/local/bin/claude',
      args: [],
      protocol: 'acp',
      env: {},
      extraModels: ['old/model'],
      permissionMode: 'full-trust',
      timeout: 600,
      capabilities: { pause: false, resume: true },
      builtin: true
    };
    const updatedBuiltin = updateAgentPayload(builtin, {
      name: 'Claude Code',
      command: '/usr/local/bin/claude',
      cwd: '',
      envEntries: [],
      extraModels: ['provider-a/model-x', 'provider-b/model-y']
    });
    expect(updatedBuiltin.extraModels).toEqual(['provider-a/model-x', 'provider-b/model-y']);

    const clearedBuiltin = updateAgentPayload(builtin, {
      name: 'Claude Code',
      command: '/usr/local/bin/claude',
      cwd: '',
      envEntries: [],
      extraModels: []
    });
    expect('extraModels' in clearedBuiltin).toBe(false);
  });
});

describe('parseAgentArgs / formatAgentArgs & 已知内置 CLI 引导（#33）', () => {
  it('按空白与引号往返解析启动参数', () => {
    expect(parseAgentArgs('')).toEqual([]);
    expect(parseAgentArgs('acp --model "sonnet 4" --flag \'x y\'')).toEqual(['acp', '--model', 'sonnet 4', '--flag', 'x y']);
    expect(formatAgentArgs(['acp', '--dir', '/my dir'])).toBe('acp --dir "/my dir"');
  });

  it('识别裸 agy / gemini / 整行粘贴命令并给出重扫与一键补全参数建议', () => {
    const bareAgy = detectKnownCliLaunchHint('/opt/homebrew/bin/agy', '');
    expect(bareAgy).toMatchObject({ builtinId: 'antigravity', suggestedArgs: 'acp' });
    expect(bareAgy?.message).toContain('重新扫描本机 CLI');

    // 已补全 acp 后不再告警
    expect(detectKnownCliLaunchHint('agy', 'acp')).toBeUndefined();

    // 整行把参数粘进启动命令时给出拆分建议
    const pasted = detectKnownCliLaunchHint('agy acp', '');
    expect(pasted).toMatchObject({ builtinId: 'antigravity', suggestedCommand: 'agy', suggestedArgs: 'acp' });

    // gemini 缺少 --acp 时提示补全 --acp；已有 --experimental-acp 时放行
    expect(detectKnownCliLaunchHint('gemini', '')).toMatchObject({ builtinId: 'gemini', suggestedArgs: '--acp' });
    expect(detectKnownCliLaunchHint('gemini', '--experimental-acp')).toBeUndefined();

    // claude / codex 依赖内置桥接，不给裸参数建议，强制引导重扫
    const claudeHint = detectKnownCliLaunchHint('claude', '');
    expect(claudeHint?.builtinId).toBe('claude');
    expect(claudeHint?.suggestedArgs).toBeUndefined();

    // 未知自定义 CLI 不误报
    expect(detectKnownCliLaunchHint('/usr/local/bin/my-custom-agent', '')).toBeUndefined();
  });
});

describe('Agent 默认 model 编辑、清理与失效判定 (Issue #150)', () => {
  const builtinClaude: Agent = {
    id: 'claude',
    name: 'Claude Code',
    command: '/usr/local/bin/node',
    args: ['claude-acp.mjs'],
    protocol: 'acp',
    model: 'ep-20261105140024-gtp8b',
    defaultEnv: { FOO: '1' },
    userEnv: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4219/' },
    env: { FOO: '1', ANTHROPIC_BASE_URL: 'http://127.0.0.1:4219/' },
    permissionMode: 'full-trust',
    timeout: 600,
    capabilities: { pause: false, resume: true },
    builtin: true
  };

  it('agentToDraft 回填持久化 model，updateAgentPayload 支持修改与显式清空（不再死锁旧值）', () => {
    const draft = agentToDraft(builtinClaude);
    expect(draft.model).toBe('ep-20261105140024-gtp8b');

    // 修改为有效模型
    const updated = updateAgentPayload(builtinClaude, { ...draft, model: '  DeepSeek-V4.1-Flash-1214  ' });
    expect(updated.model).toBe('DeepSeek-V4.1-Flash-1214');

    // 清空 model 后不再保留旧的 ep-20261105140024-gtp8b
    const cleared = updateAgentPayload(builtinClaude, { ...draft, model: '   ' });
    expect('model' in cleared).toBe(false);

    // 自定义 Agent 创建与更新同样支持设置与清空 model
    const createdPayload = draftToPayload({ name: 'My Bot', command: '/bin/bot', cwd: '', model: ' DeepSeek-V4.1-Flash-1214 ' });
    expect(createdPayload.model).toBe('DeepSeek-V4.1-Flash-1214');

    const customAgent: Agent = { ...builtinClaude, id: 'my-bot', builtin: false };
    const customCleared = updateAgentPayload(customAgent, { ...agentToDraft(customAgent), model: '' });
    expect('model' in customCleared).toBe(false);
  });

  it('validateAgentModel / validateDraft 拦截含控制字符的默认 model 并允许留空', () => {
    expect(validateAgentModel('')).toBeUndefined();
    expect(validateAgentModel('DeepSeek-V4.1-Flash-1214')).toBeUndefined();
    expect(validateAgentModel('bad\nmodel')).toBeTruthy();

    expect(canSave({ name: '', command: '', cwd: '', model: 'bad\0id' }, { builtin: true })).toBe(false);
    expect(canSave({ name: '', command: '', cwd: '', model: '' }, { builtin: true })).toBe(true);
  });

  it('evaluateAgentModelAvailability 准确标记失效默认模型并给出推荐切换项，且尊重 extraModels 与未探测状态', () => {
    // 1. 已探测到可用列表且当前持久化 model 不在其中 -> 标为不可用并推荐默认可用模型
    const stale = evaluateAgentModelAvailability({
      configuredModel: 'ep-20261105140024-gtp8b',
      discovered: {
        models: [{ id: 'DeepSeek-V4.1-Flash-1214', name: 'DeepSeek-V4.1-Flash-1214' }],
        defaultModel: 'DeepSeek-V4.1-Flash-1214',
        source: 'acp'
      }
    });
    expect(stale.isUnavailable).toBe(true);
    expect(stale.suggestedModel).toBe('DeepSeek-V4.1-Flash-1214');
    expect(stale.runtimeDefaultModel).toBe('DeepSeek-V4.1-Flash-1214');

    // 2. 在 extraModels 中登记了该自定义模型 -> 不误报不可用
    const inExtra = evaluateAgentModelAvailability({
      configuredModel: 'custom/proxy-model',
      discovered: {
        models: [{ id: 'DeepSeek-V4.1-Flash-1214', name: 'DeepSeek-V4.1-Flash-1214' }],
        defaultModel: 'DeepSeek-V4.1-Flash-1214',
        source: 'acp'
      },
      extraModels: ['custom/proxy-model']
    });
    expect(inExtra.isUnavailable).toBe(false);
    expect(inExtra.availableModels.map(m => m.id)).toEqual(['DeepSeek-V4.1-Flash-1214', 'custom/proxy-model']);

    // 3. 探测失败带 warning 且列表为空 -> 不误报 isUnavailable，但透出 probeWarning 供 UI 提供清理入口
    const probeFailed = evaluateAgentModelAvailability({
      configuredModel: 'ep-20261105140024-gtp8b',
      discovered: {
        models: [],
        source: 'agent',
        warning: '未能通过 ACP 读取 Agent 配置'
      }
    });
    expect(probeFailed.isUnavailable).toBe(false);
    expect(probeFailed.probeWarning).toBeTruthy();
  });
});

describe('Agent modelTimeout / toolTimeout 草稿、默认值、校验与提交体 (Issue #193)', () => {
  const baseBuiltin: Agent = {
    id: 'codex',
    name: 'Codex',
    command: '/usr/local/bin/node',
    args: ['codex-acp.mjs'],
    protocol: 'acp',
    env: {},
    permissionMode: 'full-trust',
    timeout: 600,
    capabilities: { pause: false, resume: true },
    builtin: true
  };

  it('未自定义超时时展示真实具体生效值，并尊重 agent.timeout 与环境变量覆写', () => {
    const autoDraft = agentToDraft(baseBuiltin);
    expect(autoDraft.modelTimeout).toBe('600');
    expect(autoDraft.modelTimeoutCustom).toBe(false);
    expect(autoDraft.toolTimeout).toBe('1800');
    expect(autoDraft.toolTimeoutCustom).toBe(false);

    const envAgent: Agent = {
      ...baseBuiltin,
      env: { AGENTDOCK_MODEL_TIMEOUT_SECONDS: '1500', AGENTDOCK_TOOL_TIMEOUT_SECONDS: '2400' },
      userEnv: { AGENTDOCK_MODEL_TIMEOUT_SECONDS: '1500', AGENTDOCK_TOOL_TIMEOUT_SECONDS: '2400' }
    };
    const envDraft = agentToDraft(envAgent);
    expect(envDraft.modelTimeout).toBe('1500');
    expect(envDraft.modelTimeoutCustom).toBe(false);
    expect(envDraft.toolTimeout).toBe('2400');
    expect(envDraft.toolTimeoutCustom).toBe(false);

    const defaults = resolveAgentTimeoutDefaults(baseBuiltin, [], 3600);
    expect(defaults.baseModelSeconds).toBe(600);
    expect(defaults.baseToolSeconds).toBe(3600);
    expect(defaults.relaxesWithReasoningEffort).toBe(true);
  });

  it('校验非法非数字、空串与越界秒数，放行合法整数秒与未自定义的自动模式', () => {
    expect(parseAgentTimeoutInput('1200')).toBe(1200);
    expect(parseAgentTimeoutInput('12.5')).toBeUndefined();
    expect(parseAgentTimeoutInput('abc')).toBeUndefined();

    expect(validateAgentTimeoutField('10', false, 'model')).toBeUndefined();
    expect(validateAgentTimeoutField('', true, 'model')).toBeTruthy();
    expect(validateAgentTimeoutField('abc', true, 'model')).toBeTruthy();
    expect(validateAgentTimeoutField('29', true, 'model')).toBeTruthy();
    expect(validateAgentTimeoutField('86401', true, 'tool')).toBeTruthy();
    expect(validateAgentTimeoutField('30', true, 'model')).toBeUndefined();
    expect(validateAgentTimeoutField('86400', true, 'tool')).toBeUndefined();

    const invalidBuiltinErrors = validateDraft(
      { ...agentToDraft(baseBuiltin), modelTimeout: '10', modelTimeoutCustom: true, toolTimeout: 'abc', toolTimeoutCustom: true },
      { builtin: true }
    );
    expect(invalidBuiltinErrors.map(e => e.field)).toEqual(['modelTimeout', 'toolTimeout']);
    expect(canSave(
      { ...agentToDraft(baseBuiltin), modelTimeout: '10', modelTimeoutCustom: true },
      { builtin: true }
    )).toBe(false);
  });

  it('draftToPayload 与 updateAgentPayload 正确透传自定义超时并在恢复推荐时省略字段', () => {
    // 未自定义时不额外下发 modelTimeout/toolTimeout，保留服务端按思考深度自动放宽
    const defaultCreate = draftToPayload({ ...newAgentDraft(), name: 'Slow Bot', command: '/bin/slow' });
    expect('modelTimeout' in defaultCreate).toBe(false);
    expect('toolTimeout' in defaultCreate).toBe(false);

    // 自定义创建时透传整数秒
    const customCreate = draftToPayload({
      ...newAgentDraft(),
      name: 'Slow Bot',
      command: '/bin/slow',
      modelTimeout: '1200',
      modelTimeoutCustom: true,
      toolTimeout: '3600',
      toolTimeoutCustom: true
    });
    expect(customCreate).toMatchObject({ modelTimeout: 1200, toolTimeout: 3600 });

    // 内置 Agent 覆写与一键恢复推荐（清除）
    const withCustom = updateAgentPayload(baseBuiltin, {
      ...agentToDraft(baseBuiltin),
      modelTimeout: '1800',
      modelTimeoutCustom: true,
      toolTimeout: '7200',
      toolTimeoutCustom: true
    });
    expect(withCustom).toMatchObject({ modelTimeout: 1800, toolTimeout: 7200 });

    const persistedBuiltin: Agent = { ...baseBuiltin, modelTimeout: 1800, toolTimeout: 7200 };
    const resetBuiltin = updateAgentPayload(persistedBuiltin, {
      ...agentToDraft(persistedBuiltin),
      modelTimeout: '600',
      modelTimeoutCustom: false,
      toolTimeout: '1800',
      toolTimeoutCustom: false
    });
    expect('modelTimeout' in resetBuiltin).toBe(false);
    expect('toolTimeout' in resetBuiltin).toBe(false);

    // 自定义 Agent 同样支持覆写与清除
    const persistedCustom: Agent = { ...baseBuiltin, id: 'custom-bot', builtin: false, modelTimeout: 1200, toolTimeout: 3600 };
    const resetCustom = updateAgentPayload(persistedCustom, {
      ...agentToDraft(persistedCustom),
      modelTimeout: '600',
      modelTimeoutCustom: false,
      toolTimeout: '1800',
      toolTimeoutCustom: false
    });
    expect('modelTimeout' in resetCustom).toBe(false);
    expect('toolTimeout' in resetCustom).toBe(false);
  });
});
