import { describe, expect, it, vi } from 'vitest';
import type { Session } from '@agent-dock/agent-dock-shared';
import { buildInitialSystemPrompt, composeSessionSystemPrompt } from './initial-system-prompt.js';

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'ses_1',
    agentId: 'codex',
    state: 'created',
    cwd: '/tmp',
    runId: 'run_1',
    engine: 'acpx',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides
  };
}

describe('会话初始 system prompt', () => {
  it('保留原提示词，并带上当前会话 ID 与一次性运行约束', () => {
    const result = buildInitialSystemPrompt({ id: 'ses_main', systemPrompt: 'Agent 原有提示词' });
    expect(result.startsWith('Agent 原有提示词')).toBe(true);
    expect(result).toContain('[AgentDock]');
    expect(result).toContain('ses_main');
    expect(result).toMatch(/同步等到结果/);
    expect(result).toMatch(/ACPX 按轮次收口/);
    expect(result).toMatch(/background task/);
    expect(result).toContain('run_command(IsDaemon=true)');
    expect(result).toContain('agent-dock task start');
    expect(result).toContain('agent-dock schedule');
    expect(result).toMatch(/内置 `schedule`/);
    expect(result).toMatch(/不会同步到 AgentDock 会话或推送飞书/);
    expect(result).toMatch(/严禁结束本轮/);
    expect(result).toMatch(/dev server/);
  });

  it('定时与会话通信只指向 CLI 入口和 -h，并拦住进程内的替代工具与宿主内置提问工具冲突', () => {
    for (const session of [{ id: 'ses_main' }, { id: 'ses_side', source: 'side-chat' }]) {
      const result = buildInitialSystemPrompt(session);
      expect(result).toContain('agent-dock schedule -h');
      expect(result).toContain('agent-dock session -h');
      expect(result).toMatch(/不要用 CronCreate/);
      expect(result).toMatch(/不要用 Claude 的 ListAgents/);
      expect(result).toMatch(/原生输出卡片 XML 协议/);
      expect(result).toMatch(/AskUserQuestion \/ ask_question \/ request_user_input/);
    }
  });

  it('不再内嵌命令细节，控制在少量行数', () => {
    const result = buildInitialSystemPrompt({ id: 'ses_main' });
    expect(result).not.toContain('--delivery');
    expect(result).not.toContain('TARGET_ID');
    expect(result.split('\n').length).toBeLessThanOrEqual(6);
  });

  it('Herdr 执行引擎下给出精准简洁的 Herdr 运行引导并声明原生卡片优先级', () => {
    const result = buildInitialSystemPrompt({ id: 'ses_herder_1', engine: 'herder' });
    expect(result).toContain('Herdr');
    expect(result).toContain('ses_herder_1');
    expect(result).toContain('agent-dock schedule -h');
    expect(result).toContain('agent-dock theme -h');
    expect(result).toMatch(/原生输出卡片 XML 协议/);
    expect(result).toMatch(/AskUserQuestion \/ ask_question \/ request_user_input/);
    expect(result).not.toContain('ACPX 按轮次收口');
  });

  it('composeSessionSystemPrompt 为主会话常驻运行时约束与已启用插件协议，并在关闭时保持零注入且不影响非交互会话', async () => {
    const mainAcp = makeSession({ id: 'ses_main_acp', source: 'assistant-main', engine: 'acpx', systemPrompt: '主会话基础提示词' });
    const withPlugins = await composeSessionSystemPrompt(mainAcp, {
      hasExplicitSystemPrompt: true,
      getPluginGuidance: async () => '[AgentDock 用户询问卡片协议]'
    });
    expect(withPlugins).toContain('主会话基础提示词');
    expect(withPlugins).toContain('ses_main_acp');
    expect(withPlugins).toContain('[AgentDock 用户询问卡片协议]');

    // 当全部插件关闭时 getPluginGuidance 返回 undefined -> 零插件协议注入
    const withoutPlugins = await composeSessionSystemPrompt(mainAcp, {
      hasExplicitSystemPrompt: true,
      getPluginGuidance: async () => undefined
    });
    expect(withoutPlugins).toContain('主会话基础提示词');
    expect(withoutPlugins).toContain('ses_main_acp');
    expect(withoutPlugins).not.toContain('[AgentDock 用户询问卡片协议]');

    // 非主会话且显式传了 systemPrompt 的 ACP 专用会话（如 router / lark-avatar）保持调用方原提示词不被污染
    const getPluginGuidance = vi.fn(async () => '[不应拼接]');
    const router = makeSession({ id: 'ses_router', source: 'router', engine: 'acpx', systemPrompt: '路由专用提示词' });
    expect(await composeSessionSystemPrompt(router, { hasExplicitSystemPrompt: true, getPluginGuidance })).toBe('路由专用提示词');
    expect(getPluginGuidance).not.toHaveBeenCalled();

    // Herdr cli-flag 普通会话保持既有行为：拼接运行引导与插件协议
    const herderNormal = makeSession({
      id: 'ses_herder_2',
      engine: 'herder',
      engineCapabilities: {
        engine: 'herder',
        systemPromptChannel: 'cli-flag',
        steering: false,
        permissionEscalation: false,
        sessionResume: true,
        structuredUsage: false,
        multiTurnQueue: true
      } as Session['engineCapabilities']
    });
    const herderPrompt = await composeSessionSystemPrompt(herderNormal, {
      hasExplicitSystemPrompt: false,
      getPluginGuidance: async () => '[Herdr 插件协议]'
    });
    expect(herderPrompt).toContain('Herdr');
    expect(herderPrompt).toContain('[Herdr 插件协议]');
  });
});
