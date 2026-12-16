import {
  DEFAULT_ORCHESTRATION_MAX_DEPTH,
  type Session,
  type SessionOrchestratorMode
} from '@agent-dock/agent-dock-shared';
import type { StoredLarkConfig } from './config.js';
import { normalizeLarkTurnSyncConfig } from './config.js';

export type SuperagentCommand =
  | { kind: 'set'; mode: SessionOrchestratorMode; followUpPrompt?: string }
  | { kind: 'status' }
  | { kind: 'help'; invalidArg?: string };

export interface SuperagentCapableRuntime {
  setOrchestratorMode?(
    id: string,
    patch: { orchestratorMode?: SessionOrchestratorMode | null; orchestratorMaxDepth?: number | null }
  ): Promise<Pick<Session, 'id'> & Partial<Pick<Session, 'orchestratorMode' | 'orchestrationDepth' | 'orchestratorMaxDepth'>>>;
}

export interface SuperagentCommandResult {
  handled: true;
  ok: boolean;
  /** 若用户发送了 `/superagent on <后续任务>` 或 `/superagent once <后续任务>` 且切换成功，附带剥离命令后的正文继续派发。 */
  followUpPrompt?: string;
  title: string;
  markdown: string;
  plainText: string;
  mode?: SessionOrchestratorMode;
}

const ON_TOKENS = new Set(['on', 'enable', 'enabled', 'true', '1', '开', '开启']);
const OFF_TOKENS = new Set(['off', 'disable', 'disabled', 'false', '0', '关', '关闭']);
const ONCE_TOKENS = new Set(['once', 'single', 'temp', '1x', '单次', '单轮', '临时']);
const STATUS_TOKENS = new Set(['status', 'check', 'info', '?', '状态']);

/**
 * 解析飞书机器人入口的 `/superagent` 编排模式控制命令。
 * 必须在拼接预注入 Prompt、`[用户请求]` 等上下文包装之前调用，避免把命令当作普通对话发给模型。
 */
export function parseSuperagentCommand(rawText: string): SuperagentCommand | undefined {
  const trimmed = rawText.trim();
  const match = trimmed.match(/^\/superagent(?:\s+([\s\S]*))?$/i);
  if (!match) return undefined;
  const rest = (match[1] ?? '').trim();
  if (!rest) return { kind: 'status' };
  const tokenMatch = rest.match(/^(\S+)(?:\s+([\s\S]*))?$/);
  const token = (tokenMatch?.[1] ?? '').trim().toLowerCase();
  const remainder = (tokenMatch?.[2] ?? '').trim();
  if (ON_TOKENS.has(token)) {
    return { kind: 'set', mode: 'on', ...(remainder ? { followUpPrompt: remainder } : {}) };
  }
  if (OFF_TOKENS.has(token)) {
    return { kind: 'set', mode: 'off', ...(remainder ? { followUpPrompt: remainder } : {}) };
  }
  if (ONCE_TOKENS.has(token)) {
    return { kind: 'set', mode: 'once', ...(remainder ? { followUpPrompt: remainder } : {}) };
  }
  if (STATUS_TOKENS.has(token) && !remainder) {
    return { kind: 'status' };
  }
  return { kind: 'help', invalidArg: tokenMatch?.[1] ?? rest };
}

const MODE_LABELS: Record<SessionOrchestratorMode, string> = {
  off: '已关闭（普通直执模式）',
  on: '常开编排（SuperAgent）',
  once: '单轮编排（下一轮派活后自动关闭）'
};

function usageLine(): string {
  return '`/superagent on`（常开）、`/superagent once`（仅下一轮）、`/superagent off`（关闭）、`/superagent status`（查看状态）';
}

export async function executeSuperagentCommand(
  runtime: SuperagentCapableRuntime,
  session: Pick<Session, 'id' | 'source' | 'orchestratorMode' | 'orchestrationDepth' | 'orchestratorMaxDepth'>,
  command: SuperagentCommand,
  options: {
    botConfig?: StoredLarkConfig;
    validate?: (sessionId: string, mode: SessionOrchestratorMode) => Promise<unknown>;
  } = {}
): Promise<SuperagentCommandResult> {
  const usage = usageLine();

  if (command.kind === 'help') {
    const markdown = [
      `**未识别的 \`/superagent\` 参数**：\`${command.invalidArg ?? ''}\``,
      '',
      '为避免误把命令当作普通对话发送，本次未向模型派发。',
      `可用用法：${usage}`,
      '如需开启后立即派活，可发送 `/superagent on <你的任务>` 或 `/superagent once <你的任务>`。'
    ].join('\n');
    return {
      handled: true,
      ok: false,
      title: 'SuperAgent 编排模式用法说明',
      markdown,
      plainText: markdown.replace(/\*\*/g, '')
    };
  }

  const isMain = session.source === 'assistant-main';
  const currentMode: SessionOrchestratorMode = isMain ? 'on' : (session.orchestratorMode ?? 'off');
  const depth = session.orchestrationDepth ?? 0;
  const maxDepth = session.orchestratorMaxDepth ?? DEFAULT_ORCHESTRATION_MAX_DEPTH;
  const syncCfg = normalizeLarkTurnSyncConfig(options.botConfig?.turnSync);
  const supervisionSyncDisabled = !syncCfg.enabled || !syncCfg.sources.supervision;
  const syncWarning = supervisionSyncDisabled
    ? '\n- ⚠️ 当前机器人已关闭「系统督办同步」，子任务完成后异步整理结论不会自动回推到本群；建议在飞书设置中开启「全轮次同步 → 系统督办」。'
    : '';

  if (command.kind === 'status') {
    const markdown = [
      `**SuperAgent 编排模式：${isMain ? '主会话常驻开启' : MODE_LABELS[currentMode]}**`,
      '',
      `- 当前会话：\`${session.id}\` · 嵌套深度 \`${depth}/${maxDepth}\``,
      `- 机器人输出策略：编排回复 \`${options.botConfig?.superagent?.orchestratorReplyMode ?? 'all'}\` · 子会话过程 \`${options.botConfig?.superagent?.subtaskVisibility ?? 'silent'}\``,
      `- 用法：${usage}${syncWarning}`
    ].join('\n');
    return {
      handled: true,
      ok: true,
      title: `SuperAgent 模式：${isMain ? '常驻开启' : MODE_LABELS[currentMode]}`,
      markdown,
      plainText: markdown.replace(/\*\*/g, ''),
      mode: currentMode
    };
  }

  if (isMain && command.mode === 'off') {
    const markdown = '**主会话始终具备 SuperAgent 编排能力**，无法通过 `/superagent off` 关闭。';
    return {
      handled: true,
      ok: false,
      title: '主会话无需关闭 SuperAgent',
      markdown,
      plainText: markdown.replace(/\*\*/g, ''),
      mode: 'on'
    };
  }

  if (!runtime.setOrchestratorMode) {
    const markdown = '**当前运行环境不支持动态切换 SuperAgent 模式**，请升级 AgentDock 服务端。';
    return {
      handled: true,
      ok: false,
      title: 'SuperAgent 切换不可用',
      markdown,
      plainText: markdown.replace(/\*\*/g, '')
    };
  }

  try {
    if (options.validate) {
      await options.validate(session.id, command.mode);
    }
    const updated = await runtime.setOrchestratorMode(session.id, { orchestratorMode: command.mode });
    const nextMode: SessionOrchestratorMode = updated.orchestratorMode ?? command.mode;
    const markdown = [
      `**已切换 SuperAgent 编排模式：${MODE_LABELS[nextMode]}**`,
      '',
      `- 作用域：当前飞书会话 \`${session.id}\`（无需重启，下轮立即生效）`,
      nextMode === 'off'
        ? '- 后续消息将直接执行；此前尚未关闭的在途子任务仍会按原策略向本会话汇报。'
        : '- 后续可执行请求将自动拆解并派发侧边子会话，完成后自动汇报验收并回推结论。',
      syncWarning ? syncWarning.slice(1) : ''
    ].filter(Boolean).join('\n');
    return {
      handled: true,
      ok: true,
      ...(command.followUpPrompt ? { followUpPrompt: command.followUpPrompt } : {}),
      title: `SuperAgent：${MODE_LABELS[nextMode]}`,
      markdown,
      plainText: markdown.replace(/\*\*/g, ''),
      mode: nextMode
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const markdown = `**无法切换 SuperAgent 模式**\n\n${message}`;
    return {
      handled: true,
      ok: false,
      title: 'SuperAgent 切换失败',
      markdown,
      plainText: markdown.replace(/\*\*/g, ''),
      mode: currentMode
    };
  }
}
