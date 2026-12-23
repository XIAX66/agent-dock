import type { Session } from '@agent-dock/agent-dock-shared';

/**
 * 只在创建持久 ACP 会话时写入，后续轮次不再追加。
 *
 * 这里只放「不提醒就会做错」的约束和入口，具体用法放在 `agent-dock session -h` / `agent-dock schedule -h`，
 * 让 Agent 用到时再读：system prompt 每轮都占上下文，命令细节只在少数轮次有用。
 *
 * 禁用项（CronCreate、ListAgents 等）必须留在这里：Agent 不知道有 agent-dock 能力时会直接拿内置工具凑，
 * 根本走不到读 -h 那一步。
 */
export function buildRuntimeGuidance(sessionId: string, engine?: Session['engine']): string {
  if (engine === 'herder') {
    return `[AgentDock]
你运行在 AgentDock（Herdr 直连终端）托管的会话中，当前会话 ID：${sessionId}。
- 定时 / 周期执行 / 「X 点提醒我」用 \`agent-dock schedule\`（先运行 \`agent-dock schedule -h\`）。
- 与主会话 / 侧边会话通信用 \`agent-dock session\`（先运行 \`agent-dock session -h\`）；自定义配色 / 主题用 \`agent-dock theme\`（\`agent-dock theme -h\`）。
- 已启用 AgentDock 交互卡片插件时，需要用户多选一、拍板或确认优先使用 AgentDock 原生输出卡片 XML 协议，避免调用宿主内置交互提问工具（如 AskUserQuestion / ask_question / request_user_input）导致与原生卡片冲突或在无桌面 UI 通道失效。`;
  }
  return `[AgentDock]
你运行在 AgentDock（ACPX）托管的会话中，当前会话 ID：${sessionId}。
- 【硬约束 · 高于内置异步提示】ACPX 按轮次收口：本轮一旦结束（end_turn），任何宿主内置后台任务（background task，含 Antigravity \`run_command(IsDaemon=true)\` / 超时转后台、Claude \`run_in_background\`）、内置 \`schedule\`/timer、内置 subAgent/swarm 或后台进程（&、nohup、tmux 等）的退出/失败/完成事件都不会同步到 AgentDock 会话或推送飞书（进程亦可能被终止）。凡是需要拿结果或追踪成败的命令/训练/构建/测试/CI，严禁托管给上述内置后台并严禁结束本轮承诺「退出/报错/后台跑完后系统会自动通知我」；必须在本轮工具调用内同步等到结果，或改用 \`agent-dock task start\`（独立托管子会话）/\`agent-dock schedule\`（定时/周期巡检）；仅用户明确要求启动的常驻服务（如 dev server / 隧道）除外。
- 定时 / 周期执行 / 「X 点提醒我」用 \`agent-dock schedule\`，不要用 CronCreate、ScheduleWakeup、内置 \`schedule\`、/loop、crontab 或 sleep 轮询。
- 与主会话 / 侧边会话通信用 \`agent-dock session\`，不要用 Claude 的 ListAgents / SendMessage；已启用交互卡片插件时，需要用户多选一、拍板或确认优先使用 AgentDock 原生输出卡片 XML 协议，避免调用宿主内置交互提问工具（如 AskUserQuestion / ask_question / request_user_input）导致与原生卡片冲突或在 ACP / 飞书等通道失效。
- 用到以上能力前，先运行 \`agent-dock schedule -h\` 或 \`agent-dock session -h\` 读用法；自定义配色 / 导入 VS Code 主题（.vsix/.json/.jsonc）用 \`agent-dock theme\`（\`agent-dock theme -h\`，加 \`--apply\` 实时换肤）。`;
}

export function buildInitialSystemPrompt(session: Pick<Session, 'id' | 'source' | 'systemPrompt' | 'engine'>): string {
  return [session.systemPrompt?.trim(), buildRuntimeGuidance(session.id, session.engine)].filter(Boolean).join('\n\n');
}

export interface ComposeSessionSystemPromptOptions {
  hasExplicitSystemPrompt?: boolean;
  /** 读取当前会话已启用的输出插件初始系统提示词（全部关闭时返回 undefined，保持零注入）。 */
  getPluginGuidance?: (session: Session) => string | undefined | Promise<string | undefined>;
}

/**
 * 统一拼装会话初始 systemPrompt：
 * - 普通会话（无显式 systemPrompt）：保留 Agent 级提示词 + 附加运行时约束；Herdr cli-flag 同时拼入已启用的输出插件协议；
 * - 主会话（`source: 'assistant-main'`）：即使调用方显式传入了主会话提示词，也同样附加运行时约束与已启用的输出插件协议（ACP / Herdr 均可常驻，关闭时零注入）；
 * - 其他显式传入 systemPrompt 的专用会话（router / lark-avatar / side-chat 等）：默认保留调用方原始 systemPrompt；仅 Herdr cli-flag 交互会话追加已启用插件协议。
 */
export async function composeSessionSystemPrompt(
  session: Session,
  options: ComposeSessionSystemPromptOptions = {}
): Promise<string | undefined> {
  const isHerderCliFlag = session.engine === 'herder' && session.engineCapabilities?.systemPromptChannel === 'cli-flag';
  if (options.hasExplicitSystemPrompt) {
    if (session.source === 'assistant-main') {
      const base = buildInitialSystemPrompt(session);
      const pluginGuidance = options.getPluginGuidance ? await options.getPluginGuidance(session) : undefined;
      return [base, pluginGuidance].filter(Boolean).join('\n\n') || undefined;
    }
    if (isHerderCliFlag && options.getPluginGuidance) {
      const pluginGuidance = await options.getPluginGuidance(session);
      return pluginGuidance ? [session.systemPrompt?.trim(), pluginGuidance].filter(Boolean).join('\n\n') : session.systemPrompt;
    }
    return session.systemPrompt;
  }
  const base = buildInitialSystemPrompt(session);
  if (isHerderCliFlag && options.getPluginGuidance) {
    const pluginGuidance = await options.getPluginGuidance(session);
    return [base, pluginGuidance].filter(Boolean).join('\n\n') || undefined;
  }
  return base || undefined;
}
