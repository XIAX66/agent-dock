import {
  agentConfigSchema,
  antigravityAuthErrorPattern,
  askUserQuestionPromptModes,
  DEFAULT_ASK_USER_QUESTION_PROMPT_MODE,
  DEFAULT_EXECUTION_ENGINE,
  DEFAULT_HERDR_ENGINE_SETTINGS,
  executionEngineSettingsSchema,
  isExecutionEngineId,
  resolveAskUserQuestionPromptMode,
  type AgentConfig,
  type ExecutionEngineSettings
} from '@agent-dock/agent-dock-shared';
import { listAcpxBuiltinAgents } from '@agent-dock/agent-dock-acp-client';
import { discoverHerdrBuiltinAgents } from '@agent-dock/agent-dock-herder-client';
import { commandExists, withLocalBinInPath } from '@agent-dock/agent-dock-transports';
import { z } from 'zod';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

export const ACXP_VERSION = '0.20.0';

export const appConfigSchema = z.object({
  host: z.string().default('0.0.0.0'),
  port: z.number().int().positive().default(4310),
  databaseUrl: z.string().default('./.agentdock/agentdock.db'),
  acpxCommand: z.string().default('acpx'),
  executionEngine: executionEngineSettingsSchema.default({
    defaultEngine: DEFAULT_EXECUTION_ENGINE,
    herder: DEFAULT_HERDR_ENGINE_SETTINGS
  }),
  askUserQuestionPromptMode: z.enum(askUserQuestionPromptModes).default(DEFAULT_ASK_USER_QUESTION_PROMPT_MODE),
  driverIdleTimeoutMs: z.number().nonnegative().default(6 * 60 * 60_000),
  cleanupIntervalMs: z.number().positive().default(5 * 60_000),
  /** agentdock 自身的根目录。内置 Agent 的默认 cwd、数据库路径、平台借 Agent 跑任务时的默认工作目录都落在这里。 */
  defaultCwd: z.string().default(process.cwd()),
  agents: z.array(agentConfigSchema).default([])
});
export type AppConfig = z.infer<typeof appConfigSchema>;

interface AgentDetail {
  name: string;
  cli: string | string[];
  argvExecutable?: boolean;
  idleTimeoutMs?: number;
  authErrorPattern?: string;
}

const agentDetails: Record<string, AgentDetail> = {
  pi: { name: 'Pi', cli: 'pi' }, openclaw: { name: 'OpenClaw', cli: 'openclaw' }, codex: { name: 'Codex', cli: 'codex' }, claude: { name: 'Claude Code', cli: 'claude' },
  gemini: { name: 'Gemini', cli: 'gemini' }, cursor: { name: 'Cursor Agent', cli: 'cursor-agent' }, copilot: { name: 'GitHub Copilot', cli: 'copilot' }, droid: { name: 'Factory Droid', cli: 'droid' },
  'fast-agent': { name: 'fast-agent', cli: 'fast-agent-mcp' }, 'grok-build': { name: 'Grok Build', cli: 'grok' }, iflow: { name: 'iFlow', cli: 'iflow' }, kilocode: { name: 'Kilocode', cli: 'kilocode' },
  kimi: { name: 'Kimi', cli: 'kimi' }, kiro: { name: 'Kiro', cli: 'kiro-cli-chat' }, mcode: { name: 'MiniMax Code', cli: 'mcode' }, mux: { name: 'Mux', cli: 'mux' }, opencode: { name: 'OpenCode', cli: 'opencode' },
  pool: { name: 'Poolside', cli: 'pool' }, qoder: { name: 'Qoder', cli: 'qodercli' }, qwen: { name: 'Qwen Code', cli: 'qwen' }, trae: { name: 'Trae', cli: 'traecli' }, zeroclaw: { name: 'ZeroClaw', cli: 'zeroclaw' },
  antigravity: { name: 'Google Antigravity', cli: ['agy', 'antigravity'], argvExecutable: true, idleTimeoutMs: 15 * 60_000, authErrorPattern: antigravityAuthErrorPattern }
};

export function cliVersion(command: string, prefixArgs: string[] = []): string | undefined {
  for (const args of [['--version'], ['-V'], ['version']]) {
    const result = spawnSync(command, [...prefixArgs, ...args], { encoding: 'utf8', timeout: 1500, env: withLocalBinInPath({ ...process.env, NO_COLOR: '1' }) });
    const line = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.split(/\r?\n/).map(value => value.trim()).find(Boolean);
    if (result.status === 0 && line) return line.slice(0, 100);
  }
  return undefined;
}

let scannedBuiltinAgents: Array<Omit<AgentConfig, 'cwd'>> | undefined;
export interface BuiltinAgentDiscoveryDependencies {
  commandExists?: (command: string) => boolean;
  cliVersion?: (command: string, prefixArgs?: string[]) => string | undefined;
}

export interface BuiltinAgentsOptions {
  /** 设为 true 时绕过进程级缓存，按当前 daemon 进程的 PATH 重新探测已安装的内置 CLI。 */
  refresh?: boolean;
  dependencies?: BuiltinAgentDiscoveryDependencies;
}

export function resetBuiltinAgentsCache(): void {
  scannedBuiltinAgents = undefined;
}

export function discoverBuiltinAgents(
  entries = listAcpxBuiltinAgents(),
  dependencies: BuiltinAgentDiscoveryDependencies = {}
): Array<Omit<AgentConfig, 'cwd'>> {
  const exists = dependencies.commandExists ?? commandExists;
  const version = dependencies.cliVersion ?? cliVersion;
  const coveredIds = new Set<string>();
  const coveredCommands = new Set<string>();

  const acpAgents = entries.flatMap(({ id, argv }) => {
    const detail = agentDetails[id];
    if (!detail) return [];
    const commands = Array.isArray(detail.cli) ? detail.cli : [detail.cli];
    const installed = commands.some(exists) || Boolean(detail.argvExecutable && argv[0] && exists(argv[0]));
    if (!installed) return [];
    coveredIds.add(id);
    if (argv[0]) coveredCommands.add(argv[0]);
    for (const cmd of commands) coveredCommands.add(cmd);
    return [{
      id,
      name: detail.name,
      command: argv[0]!,
      args: argv.slice(1),
      protocol: 'acp' as const,
      env: {},
      permissionMode: 'full-trust' as const,
      timeout: 600,
      capabilities: { pause: false, resume: true },
      builtin: true,
      version: id === 'antigravity' ? version(argv[0]!) : id === 'codex' ? version(argv[0]!, argv.slice(1)) : version(commands[0]!),
      ...(detail.idleTimeoutMs !== undefined ? { idleTimeoutMs: detail.idleTimeoutMs } : {}),
      ...(detail.authErrorPattern !== undefined ? { authErrorPattern: detail.authErrorPattern } : {})
    }];
  });

  const herdrAgents = discoverHerdrBuiltinAgents({
    excludeIds: coveredIds,
    excludeCommands: coveredCommands,
    dependencies: {
      commandExists: exists,
      cliVersion: command => version(command)
    }
  });

  return [...acpAgents, ...herdrAgents];
}

const scanBuiltinAgents = (options: BuiltinAgentsOptions = {}) => {
  if (options.dependencies) {
    const discovered = discoverBuiltinAgents(undefined, options.dependencies);
    if (options.refresh) scannedBuiltinAgents = discovered;
    return discovered;
  }
  if (options.refresh || !scannedBuiltinAgents) {
    scannedBuiltinAgents = discoverBuiltinAgents();
  }
  return scannedBuiltinAgents;
};
export const builtinAgents = (cwd = process.cwd(), options: BuiltinAgentsOptions = {}): AgentConfig[] =>
  scanBuiltinAgents(options).map(agent => ({ ...agent, cwd }));

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const extra = env.AGENTDOCK_AGENTS_JSON ? JSON.parse(env.AGENTDOCK_AGENTS_JSON) : [];
  // 相对路径在这里就解析成绝对路径：这个值现在会通过 /api/platform-ai 回到前端当「工作目录」展示，
  // 也会被直接塞给 spawn 出来的 agent 进程，留一个相对的 cwd 只会让两边都对不上。
  const defaultCwd = resolve(env.AGENTDOCK_DEFAULT_CWD ?? process.cwd());
  const agents = new Map(builtinAgents(defaultCwd).map(agent => [agent.id, agent]));
  for (const agent of extra) {
    const configured = agentConfigSchema.parse(agent);
    if (commandExists(configured.command)) agents.set(configured.id, { ...configured, cwd: configured.cwd ?? defaultCwd, version: configured.version ?? cliVersion(configured.command) });
  }
  const envDefaultEngine = env.AGENTDOCK_DEFAULT_ENGINE?.trim().toLowerCase();
  const executionEngine: ExecutionEngineSettings = {
    defaultEngine: isExecutionEngineId(envDefaultEngine) ? envDefaultEngine : DEFAULT_EXECUTION_ENGINE,
    herder: {
      socketPath: env.AGENTDOCK_HERDR_SOCKET_PATH?.trim() ?? DEFAULT_HERDR_ENGINE_SETTINGS.socketPath,
      sessionName: env.AGENTDOCK_HERDR_SESSION?.trim() ?? DEFAULT_HERDR_ENGINE_SETTINGS.sessionName,
      binaryPath: env.AGENTDOCK_HERDR_BINARY?.trim() || DEFAULT_HERDR_ENGINE_SETTINGS.binaryPath,
      enableTranscriptSidecar: env.AGENTDOCK_HERDR_TRANSCRIPT_SIDECAR !== undefined
        ? !['0', 'false', 'off'].includes(env.AGENTDOCK_HERDR_TRANSCRIPT_SIDECAR.trim().toLowerCase())
        : DEFAULT_HERDR_ENGINE_SETTINGS.enableTranscriptSidecar,
      autoStartServer: env.AGENTDOCK_HERDR_AUTO_START !== undefined
        ? !['0', 'false', 'off'].includes(env.AGENTDOCK_HERDR_AUTO_START.trim().toLowerCase())
        : DEFAULT_HERDR_ENGINE_SETTINGS.autoStartServer
    }
  };
  return appConfigSchema.parse({
    host: env.AGENTDOCK_LOCAL_ONLY === 'true' ? '127.0.0.1' : env.AGENTDOCK_HOST,
    port: env.AGENTDOCK_PORT ? Number(env.AGENTDOCK_PORT) : undefined,
    databaseUrl: resolve(defaultCwd, env.AGENTDOCK_DATABASE_URL ?? './.agentdock/agentdock.db'),
    acpxCommand: env.AGENTDOCK_ACPX_COMMAND,
    executionEngine,
    askUserQuestionPromptMode: resolveAskUserQuestionPromptMode(env),
    driverIdleTimeoutMs: env.AGENTDOCK_DRIVER_IDLE_TIMEOUT_MS ? Number(env.AGENTDOCK_DRIVER_IDLE_TIMEOUT_MS) : undefined,
    cleanupIntervalMs: env.AGENTDOCK_CLEANUP_INTERVAL_MS ? Number(env.AGENTDOCK_CLEANUP_INTERVAL_MS) : undefined,
    defaultCwd,
    agents: [...agents.values()]
  });
}
