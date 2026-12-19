import type { AgentConfig } from '@agent-dock/agent-dock-shared';

function commandBasenameWithoutExt(command: string): string {
  const normalized = command.trim().replaceAll('\\', '/');
  const base = normalized.split('/').pop() ?? '';
  return base.replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase();
}

function isCursorAcpTarget(
  agent: Pick<AgentConfig, 'id' | 'command' | 'args'>,
  acpIndex: number
): boolean {
  const base = commandBasenameWithoutExt(agent.command);
  if (base === 'cursor-agent') return true;
  if (base === 'cursor') return agent.args.slice(0, acpIndex).includes('agent');
  if (base === 'agent') return true;
  return agent.id.toLowerCase() === 'cursor';
}

/**
 * 解析传递给 acpx `agentRegistry` 及外部会话 ACP 子进程的真实启动参数。
 *
 * `cursor-agent`（或 `agent` / `cursor agent`）在 `acp` 子命令下需要全局前置 `--trust`
 * 才能在未预先信任的工作目录执行 `session/new` / `session/list` / `session/load`；
 * 仅在 `permissionMode === 'full-trust'` 且未显式指定 `--trust`（含 `--trust=...`）时
 * 于运行时动态注入，避免在非 full-trust 模式下越权，也不与 `--force` / `-f` / `--yolo` 混淆。
 */
export function resolveAcpxAgentArgv(
  agent: Pick<AgentConfig, 'id' | 'command' | 'args' | 'permissionMode'>
): string[] {
  const args = agent.args ?? [];
  if (!agent.command || agent.permissionMode !== 'full-trust') {
    return [agent.command, ...args];
  }
  const acpIndex = args.indexOf('acp');
  if (acpIndex < 0 || !isCursorAcpTarget(agent, acpIndex)) {
    return [agent.command, ...args];
  }
  if (args.some(arg => arg === '--trust' || arg.startsWith('--trust='))) {
    return [agent.command, ...args];
  }
  return [
    agent.command,
    ...args.slice(0, acpIndex),
    '--trust',
    ...args.slice(acpIndex)
  ];
}
