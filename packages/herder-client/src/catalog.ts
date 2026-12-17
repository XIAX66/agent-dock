import { spawn, spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import {
  isDesktopIdeLauncherCommand,
  type AgentConfig,
  type HerdrCliSupportInfo,
  type HerdrInstallState,
  type HerdrLaunchMode,
  type HerdrProbeStatus,
  type SystemPromptChannel
} from '@agent-dock/agent-dock-shared';
import { getHerdrAutoInstallSupport, resolveHerdrBinary } from './installer.js';
import { resolveHerdrSocketPath } from './protocol.js';
import { HerdrSocketClient } from './socket-client.js';
import { defaultTranscriptReaderRegistry, type TranscriptReaderRegistry } from './transcript-sidecar.js';

export interface HerdrCliDefinition {
  agentId: string;
  herdrKind: string;
  displayName: string;
  cliCommands: string[];
  launchMode?: HerdrLaunchMode;
  systemPromptChannel: SystemPromptChannel;
  /** Builds extra CLI arguments passed after `--` to `herdr agent start` (or to the CLI in `pane-shell` mode). */
  buildArgs?(input: {
    model?: string;
    reasoningEffort?: string;
    systemPrompt?: string;
    systemPromptFile?: string;
    permissionMode?: string;
    resumeSessionId?: string;
  }): string[];
}

/**
 * Built-in 24 `herdr agent start --kind` enum values verified in `herdrdev/herdr` v0.9.5.
 * Any CLI outside this set (such as `traecli` or custom user CLIs) launches seamlessly in
 * `pane-shell` mode inside a real Herdr PTY pane with full Live Terminal + JSONL sidecar support.
 */
export const HERDR_NATIVE_KINDS: ReadonlySet<string> = new Set([
  'pi', 'claude', 'codex', 'gemini', 'cursor', 'devin', 'agy', 'cline',
  'omp', 'mastracode', 'opencode', 'copilot', 'kimi', 'kiro', 'droid', 'amp',
  'grok', 'hermes', 'kilo', 'qodercli', 'qwen', 'letta', 'maki', 'muse'
]);

export function isHerdrNativeKind(kind: string): boolean {
  return HERDR_NATIVE_KINDS.has(kind.trim().toLowerCase());
}

export function shellQuoteArg(value: string): string {
  if (!value) return "''";
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

const SINGLE_LINE_ARG_MAX_CHARS = 240;

export function isShellSafeInlineArg(value: string): boolean {
  return value.length <= SINGLE_LINE_ARG_MAX_CHARS && !/[\r\n\0]/.test(value);
}

/**
 * Full 23+ built-in CLI catalog matching `herdrdev/herdr` v0.9.5 (`agents.mdx`),
 * cleanly bridging AgentDock agent IDs to Herdr `kind` identifiers without any `*-acp.mjs` wrappers.
 */
export const HERDR_NATIVE_CLI_CATALOG: readonly HerdrCliDefinition[] = [
  {
    agentId: 'claude',
    herdrKind: 'claude',
    displayName: 'Claude Code',
    cliCommands: ['claude'],
    systemPromptChannel: 'cli-flag',
    buildArgs: ({ model, systemPrompt, systemPromptFile, permissionMode, resumeSessionId }) => [
      ...(permissionMode === 'full-trust' ? ['--dangerously-skip-permissions'] : []),
      ...(model ? ['--model', model] : []),
      ...(resumeSessionId ? ['--resume', resumeSessionId] : []),
      ...(systemPromptFile
        ? ['--append-system-prompt-file', systemPromptFile]
        : systemPrompt && isShellSafeInlineArg(systemPrompt)
          ? ['--append-system-prompt', systemPrompt]
          : [])
    ]
  },
  {
    agentId: 'codex',
    herdrKind: 'codex',
    displayName: 'Codex',
    cliCommands: ['codex'],
    systemPromptChannel: 'first-turn-prefix',
    buildArgs: ({ model, reasoningEffort, permissionMode, resumeSessionId }) => {
      const args: string[] = [];
      if (resumeSessionId) args.push('resume', resumeSessionId);
      if (permissionMode === 'full-trust') args.push('--dangerously-bypass-approvals-and-sandbox');
      if (model) args.push('--model', model);
      if (reasoningEffort) args.push('-c', `model_reasoning_effort="${reasoningEffort}"`);
      return args;
    }
  },
  {
    agentId: 'antigravity',
    herdrKind: 'agy',
    displayName: 'Google Antigravity',
    cliCommands: ['agy', 'antigravity'],
    systemPromptChannel: 'first-turn-prefix',
    buildArgs: ({ model, reasoningEffort, permissionMode, resumeSessionId }) => [
      ...(permissionMode === 'full-trust' ? ['--dangerously-skip-permissions'] : []),
      ...(resumeSessionId ? ['--conversation', resumeSessionId] : []),
      ...(model ? ['--model', model] : []),
      ...(reasoningEffort ? ['--effort', reasoningEffort] : [])
    ]
  },
  {
    agentId: 'cursor',
    herdrKind: 'cursor',
    displayName: 'Cursor Agent',
    cliCommands: ['cursor-agent'],
    systemPromptChannel: 'first-turn-prefix',
    buildArgs: ({ model, permissionMode, resumeSessionId }) => [
      ...(permissionMode === 'full-trust' ? ['--trust', '--force'] : []),
      ...(resumeSessionId ? ['--resume', resumeSessionId] : []),
      ...(model ? ['--model', model] : [])
    ]
  },
  {
    agentId: 'opencode',
    herdrKind: 'opencode',
    displayName: 'OpenCode',
    cliCommands: ['opencode'],
    systemPromptChannel: 'first-turn-prefix',
    buildArgs: ({ model, resumeSessionId }) => [
      ...(resumeSessionId ? ['--session', resumeSessionId] : []),
      ...(model ? ['--model', model] : [])
    ]
  },
  {
    agentId: 'gemini',
    herdrKind: 'gemini',
    displayName: 'Gemini CLI',
    cliCommands: ['gemini'],
    systemPromptChannel: 'first-turn-prefix',
    buildArgs: ({ model, permissionMode }) => [
      ...(permissionMode === 'full-trust' ? ['--yolo'] : []),
      ...(model ? ['--model', model] : [])
    ]
  },
  {
    agentId: 'copilot',
    herdrKind: 'copilot',
    displayName: 'GitHub Copilot',
    cliCommands: ['copilot'],
    systemPromptChannel: 'first-turn-prefix',
    buildArgs: ({ model }) => (model ? ['--model', model] : [])
  },
  { agentId: 'droid', herdrKind: 'droid', displayName: 'Factory Droid', cliCommands: ['droid'], systemPromptChannel: 'first-turn-prefix' },
  { agentId: 'devin', herdrKind: 'devin', displayName: 'Devin CLI', cliCommands: ['devin'], systemPromptChannel: 'first-turn-prefix' },
  { agentId: 'kimi', herdrKind: 'kimi', displayName: 'Kimi', cliCommands: ['kimi'], systemPromptChannel: 'first-turn-prefix', buildArgs: ({ model, resumeSessionId }) => [
    ...(resumeSessionId ? ['--session', resumeSessionId] : []),
    ...(model ? ['--model', model] : [])
  ] },
  { agentId: 'kilocode', herdrKind: 'kilo', displayName: 'Kilo Code', cliCommands: ['kilo', 'kilocode'], systemPromptChannel: 'first-turn-prefix' },
  { agentId: 'hermes', herdrKind: 'hermes', displayName: 'Hermes', cliCommands: ['hermes'], systemPromptChannel: 'first-turn-prefix' },
  { agentId: 'qoder', herdrKind: 'qodercli', displayName: 'Qoder', cliCommands: ['qodercli'], systemPromptChannel: 'first-turn-prefix' },
  { agentId: 'qwen', herdrKind: 'qwen', displayName: 'Qwen Code', cliCommands: ['qwen'], systemPromptChannel: 'first-turn-prefix', buildArgs: ({ model, permissionMode }) => [
    ...(permissionMode === 'full-trust' ? ['--yolo'] : []),
    ...(model ? ['--model', model] : [])
  ] },
  { agentId: 'letta', herdrKind: 'letta', displayName: 'Letta', cliCommands: ['letta'], systemPromptChannel: 'first-turn-prefix' },
  { agentId: 'mastracode', herdrKind: 'mastracode', displayName: 'MastraCode', cliCommands: ['mastracode'], systemPromptChannel: 'first-turn-prefix' },
  { agentId: 'grok-build', herdrKind: 'grok', displayName: 'Grok Build', cliCommands: ['grok'], systemPromptChannel: 'first-turn-prefix', buildArgs: ({ model, permissionMode, resumeSessionId }) => [
    ...(permissionMode === 'full-trust' ? ['--always-approve'] : []),
    ...(resumeSessionId ? ['--resume', resumeSessionId] : []),
    ...(model ? ['--model', model] : [])
  ] },
  { agentId: 'pi', herdrKind: 'pi', displayName: 'Pi', cliCommands: ['pi'], systemPromptChannel: 'first-turn-prefix' },
  { agentId: 'omp', herdrKind: 'omp', displayName: 'OMP', cliCommands: ['omp'], systemPromptChannel: 'cli-flag', buildArgs: ({ model, reasoningEffort, systemPrompt, systemPromptFile, resumeSessionId }) => [
    ...(resumeSessionId ? [`--resume=${resumeSessionId}`] : []),
    ...(model ? [`--model=${model}`] : []),
    ...(reasoningEffort ? [`--thinking=${reasoningEffort}`] : []),
    ...(systemPromptFile
      ? [`--append-system-prompt=${systemPromptFile}`]
      : systemPrompt && isShellSafeInlineArg(systemPrompt)
        ? [`--append-system-prompt=${systemPrompt}`]
        : [])
  ] },
  { agentId: 'amp', herdrKind: 'amp', displayName: 'Amp', cliCommands: ['amp'], systemPromptChannel: 'first-turn-prefix' },
  { agentId: 'kiro', herdrKind: 'kiro', displayName: 'Kiro', cliCommands: ['kiro-cli-chat'], systemPromptChannel: 'first-turn-prefix' },
  { agentId: 'maki', herdrKind: 'maki', displayName: 'Maki', cliCommands: ['maki'], systemPromptChannel: 'first-turn-prefix' },
  { agentId: 'cline', herdrKind: 'cline', displayName: 'Cline', cliCommands: ['cline'], systemPromptChannel: 'first-turn-prefix' },
  { agentId: 'muse', herdrKind: 'muse', displayName: 'Muse', cliCommands: ['muse'], systemPromptChannel: 'first-turn-prefix' },
  {
    agentId: 'trae',
    herdrKind: 'traecli',
    displayName: 'Trae CLI',
    cliCommands: ['traecli'],
    launchMode: 'pane-shell',
    systemPromptChannel: 'first-turn-prefix',
    buildArgs: ({ model, reasoningEffort, permissionMode, resumeSessionId }) => {
      const args: string[] = [];
      if (resumeSessionId) args.push('--resume', resumeSessionId);
      if (permissionMode === 'full-trust') args.push('--dangerously-bypass-approvals-and-sandbox');
      if (model) args.push('--model', model);
      if (reasoningEffort) args.push('-c', `model_reasoning_effort="${reasoningEffort}"`);
      return args;
    }
  }
];

const catalogById = new Map<string, HerdrCliDefinition>();
for (const entry of HERDR_NATIVE_CLI_CATALOG) {
  catalogById.set(entry.agentId.toLowerCase(), entry);
  catalogById.set(entry.herdrKind.toLowerCase(), entry);
  for (const cmd of entry.cliCommands) {
    const key = cmd.toLowerCase();
    if (!catalogById.has(key)) catalogById.set(key, entry);
  }
}

export function lookupHerdrCliDefinition(agentIdOrKind: string): HerdrCliDefinition | undefined {
  return catalogById.get(agentIdOrKind.trim().toLowerCase());
}

export function resolveHerdrAgentKind(agent: Pick<AgentConfig, 'id' | 'command'>): string {
  const def = lookupHerdrCliDefinition(agent.id);
  if (def) return def.herdrKind;
  const cmdBase = agent.command.split(/[\\/]/).pop()?.replace(/\.(exe|cmd|bat|mjs|js)$/i, '') || agent.id;
  const byCmd = lookupHerdrCliDefinition(cmdBase);
  return byCmd?.herdrKind ?? agent.id;
}

export function resolveHerdrLaunchMode(agent: Pick<AgentConfig, 'id' | 'command'>): HerdrLaunchMode {
  const def = lookupHerdrCliDefinition(agent.id) ?? lookupHerdrCliDefinition(resolveHerdrAgentKind(agent));
  if (def?.launchMode) return def.launchMode;
  const kind = resolveHerdrAgentKind(agent);
  return isHerdrNativeKind(kind) ? 'herdr-native' : 'pane-shell';
}

export function resolveHerdrShellExecutable(
  agent: Pick<AgentConfig, 'id' | 'command'>,
  commandExists: (command: string) => boolean = defaultCommandExists
): string {
  const def = lookupHerdrCliDefinition(agent.id) ?? lookupHerdrCliDefinition(resolveHerdrAgentKind(agent));
  if (def) {
    // 拦截历史持久化的桌面 IDE 启动器路径（如 /usr/local/bin/cursor、*Cursor.app*、/usr/local/bin/kiro），
    // 以及 ACP 包装脚本（*-acp.mjs），统一回退到无头 CLI。
    const isDesktopLauncher = isDesktopIdeLauncherCommand(def.agentId, agent.command);
    if (
      agent.command
      && !isDesktopLauncher
      && (agent.command.includes('/') || agent.command.includes('\\'))
      && !/acp\.(m?js|cjs)$/i.test(agent.command)
    ) {
      return agent.command;
    }
    const found = def.cliCommands.find(commandExists);
    if (found) return found;
    if (def.cliCommands[0]) return def.cliCommands[0];
  }
  return agent.command;
}

export function buildPaneShellLaunchCommand(
  agent: Pick<AgentConfig, 'id' | 'command'>,
  args: string[],
  commandExists: (command: string) => boolean = defaultCommandExists
): string {
  const executable = resolveHerdrShellExecutable(agent, commandExists);
  return ['exec', executable, ...args].map(shellQuoteArg).join(' ');
}

export function buildHerdrAgentArgs(
  agent: Pick<AgentConfig, 'id' | 'command' | 'model' | 'reasoningEffort' | 'systemPrompt' | 'permissionMode'>,
  options: { resumeSessionId?: string; systemPromptFile?: string } = {}
): string[] {
  const def = lookupHerdrCliDefinition(agent.id) ?? lookupHerdrCliDefinition(resolveHerdrAgentKind(agent));
  if (def?.buildArgs) {
    return def.buildArgs({
      model: agent.model,
      reasoningEffort: agent.reasoningEffort,
      systemPrompt: agent.systemPrompt,
      systemPromptFile: options.systemPromptFile,
      permissionMode: agent.permissionMode,
      resumeSessionId: options.resumeSessionId
    });
  }
  return [
    ...(agent.model ? ['--model', agent.model] : [])
  ];
}

function withLocalBinInPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
  if (platform === 'win32') return env;
  const resolvedHome = (env.HOME ?? homedir()).trim();
  if (!resolvedHome) return env;
  const localBin = join(resolvedHome, '.local', 'bin');
  const currentPath = env.PATH ?? '';
  const entries = currentPath.split(delimiter).filter(Boolean);
  if (entries.includes(localBin)) return env;
  return {
    ...env,
    PATH: entries.length > 0 ? `${currentPath}${delimiter}${localBin}` : localBin
  };
}

export function defaultCommandExists(command: string): boolean {
  if (!command.trim()) return false;
  if (command.includes('/') || command.includes('\\')) {
    try {
      accessSync(command, constants.X_OK);
      return statSync(command).isFile();
    } catch {
      return false;
    }
  }
  return spawnSync(process.platform === 'win32' ? 'where' : 'which', [command], {
    stdio: 'ignore',
    env: withLocalBinInPath(process.env)
  }).status === 0;
}

export function readBinaryVersion(command: string): string | undefined {
  for (const args of [['--version'], ['-V'], ['version']]) {
    const res = spawnSync(command, args, { encoding: 'utf8', timeout: 1500, env: withLocalBinInPath({ ...process.env, NO_COLOR: '1' }) });
    const line = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.split(/\r?\n/).map(item => item.trim()).find(Boolean);
    if (res.status === 0 && line) return line.slice(0, 100);
  }
  return undefined;
}

export function listSupportedHerdrClis(options: {
  commandExists?: (command: string) => boolean;
  transcriptRegistry?: TranscriptReaderRegistry;
} = {}): HerdrCliSupportInfo[] {
  const exists = options.commandExists ?? defaultCommandExists;
  const registry = options.transcriptRegistry ?? defaultTranscriptReaderRegistry;
  return HERDR_NATIVE_CLI_CATALOG.map(entry => {
    const adapter = registry.getForAgent(entry.agentId) ?? registry.getForAgent(entry.herdrKind);
    return {
      agentId: entry.agentId,
      herdrKind: entry.herdrKind,
      displayName: entry.displayName,
      cliCommands: [...entry.cliCommands],
      installed: entry.cliCommands.some(exists),
      launchMode: entry.launchMode ?? 'herdr-native',
      hasTranscriptSidecar: Boolean(adapter),
      ...(adapter ? { transcriptAdapterId: adapter.id, transcriptAdapterName: adapter.displayName } : {}),
      systemPromptChannel: entry.systemPromptChannel
    };
  });
}

export interface DiscoverHerdrBuiltinAgentsOptions {
  excludeIds?: ReadonlySet<string> | readonly string[];
  excludeCommands?: ReadonlySet<string> | readonly string[];
  dependencies?: {
    commandExists?: (command: string) => boolean;
    cliVersion?: (command: string) => string | undefined;
  };
}

function normalizeExcludedCommand(command: string): string {
  const base = command.trim().split(/[\\/]/).pop() ?? '';
  return base.replace(/\.(exe|cmd|bat|mjs|js)$/i, '').toLowerCase();
}

export function discoverHerdrBuiltinAgents(
  options: DiscoverHerdrBuiltinAgentsOptions = {}
): Array<Omit<AgentConfig, 'cwd'>> {
  const exists = options.dependencies?.commandExists ?? defaultCommandExists;
  const version = options.dependencies?.cliVersion ?? readBinaryVersion;
  const excludedIds = new Set(
    Array.from(options.excludeIds ?? [], id => id.trim().toLowerCase()).filter(Boolean)
  );
  const excludedCommands = new Set(
    Array.from(options.excludeCommands ?? [], normalizeExcludedCommand).filter(Boolean)
  );

  const discovered: Array<Omit<AgentConfig, 'cwd'>> = [];
  for (const entry of HERDR_NATIVE_CLI_CATALOG) {
    if (excludedIds.has(entry.agentId.toLowerCase()) || excludedIds.has(entry.herdrKind.toLowerCase())) {
      continue;
    }
    if (entry.cliCommands.some(cmd => excludedCommands.has(normalizeExcludedCommand(cmd)))) {
      continue;
    }
    const matchedCommand = entry.cliCommands.find(exists);
    if (!matchedCommand) continue;
    const detectedVersion = version(matchedCommand);
    discovered.push({
      id: entry.agentId,
      name: entry.displayName,
      command: matchedCommand,
      args: [],
      protocol: 'pty',
      engine: 'herder',
      env: {},
      permissionMode: 'full-trust',
      timeout: 600,
      capabilities: { pause: false, resume: true },
      builtin: true,
      ...(detectedVersion ? { version: detectedVersion } : {})
    });
  }
  return discovered;
}

export interface ProbeHerdrHealthOptions {
  binaryPath?: string;
  socketPath?: string;
  sessionName?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  standardSearchDirs?: readonly string[];
  installState?: HerdrInstallState;
  commandExists?: (command: string) => boolean;
  readVersion?: (command: string) => string | undefined;
  timeoutMs?: number;
}

export async function probeHerdrHealth(options: ProbeHerdrHealthOptions = {}): Promise<HerdrProbeStatus> {
  const binaryPath = options.binaryPath?.trim() || 'herdr';
  const sessionName = options.sessionName?.trim() || undefined;
  const socketPath = resolveHerdrSocketPath({
    socketPath: options.socketPath,
    sessionName,
    homeDir: options.homeDir,
    env: options.env
  });
  const resolvedBinary = resolveHerdrBinary({
    binaryPath,
    env: options.env,
    homeDir: options.homeDir,
    platform: options.platform,
    commandExists: options.commandExists,
    standardSearchDirs: options.standardSearchDirs
  });
  const autoInstallSupport = getHerdrAutoInstallSupport({
    platform: options.platform,
    arch: options.arch,
    env: options.env
  });
  const binaryFound = resolvedBinary.found;
  const binaryVersion = binaryFound && resolvedBinary.resolvedPath
    ? (options.readVersion ?? readBinaryVersion)(resolvedBinary.resolvedPath)
    : undefined;
  const socketExists = existsSync(socketPath);
  const isolationMode: 'shared' | 'isolated' | 'custom' = options.socketPath?.trim()
    ? 'custom'
    : sessionName
      ? 'isolated'
      : 'shared';

  let reachable = false;
  let serverVersion: string | undefined;
  let protocolVersion: number | undefined;
  let activeAgentCount: number | undefined;
  let error: string | undefined;

  if (socketExists) {
    const client = new HerdrSocketClient({ socketPath, defaultTimeoutMs: options.timeoutMs ?? 2_500 });
    try {
      const pong = await client.ping(options.timeoutMs ?? 2_500);
      reachable = true;
      serverVersion = pong.version;
      protocolVersion = pong.protocol;
      try {
        const agents = await client.agentList();
        activeAgentCount = agents.length;
      } catch {
        // Optional info only
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  } else if (!binaryFound) {
    error = `Herdr binary "${binaryPath}" not found in PATH or managed path (${resolvedBinary.managedBinaryPath})`;
  } else {
    error = `Herdr socket not active at ${socketPath} (run "herdr server" or enable auto-start)`;
  }

  return {
    checkedAt: new Date().toISOString(),
    binaryPath,
    ...(resolvedBinary.resolvedPath ? { resolvedBinaryPath: resolvedBinary.resolvedPath } : {}),
    binarySource: resolvedBinary.source,
    managedBinaryPath: resolvedBinary.managedBinaryPath,
    canAutoInstall: autoInstallSupport.canAutoInstall,
    ...(autoInstallSupport.reason ? { autoInstallReason: autoInstallSupport.reason } : {}),
    ...(options.installState ? { installState: options.installState } : {}),
    binaryFound,
    ...(binaryVersion ? { binaryVersion } : {}),
    socketPath,
    ...(sessionName ? { sessionName } : {}),
    isolationMode,
    socketExists,
    reachable,
    ...(serverVersion ? { serverVersion } : {}),
    ...(protocolVersion !== undefined ? { protocolVersion } : {}),
    ...(activeAgentCount !== undefined ? { activeAgentCount } : {}),
    ...(error ? { error } : {})
  };
}

export interface EnsureHerdrServerOptions {
  binaryPath?: string;
  socketPath?: string;
  sessionName?: string;
  autoStartServer?: boolean;
  waitTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

/**
 * Ensures a Herdr server is reachable on `socketPath`.
 * If unreachable and `autoStartServer` is enabled, spawns detached `herdr [--session <name>] server`
 * (automatically discovering AgentDock-managed `~/.agentdock/bin/herdr`) and waits briefly for the
 * Unix socket to answer `ping`.
 */
export async function ensureHerdrServer(options: EnsureHerdrServerOptions = {}): Promise<HerdrSocketClient> {
  const binaryPath = options.binaryPath?.trim() || 'herdr';
  const sessionName = options.sessionName?.trim() || undefined;
  const socketPath = resolveHerdrSocketPath({
    socketPath: options.socketPath,
    sessionName,
    homeDir: options.homeDir,
    env: options.env
  });
  const client = new HerdrSocketClient({ socketPath });

  try {
    await client.ping(2_000);
    return client;
  } catch {
    if (options.autoStartServer === false) {
      throw new Error(`Herdr socket is unavailable at ${socketPath} (auto-start disabled)`);
    }
  }

  const resolvedBinary = resolveHerdrBinary({
    binaryPath,
    env: options.env,
    homeDir: options.homeDir
  });
  if (!resolvedBinary.found || !resolvedBinary.resolvedPath) {
    throw new Error(
      `Herdr CLI "${binaryPath}" is not installed. Use one-click Auto-Install in Settings -> Execution Engine, run "agent-dock herder install", or install via "curl -fsSL https://herdr.dev/install.sh | sh".`
    );
  }

  const args = [
    ...(sessionName ? ['--session', sessionName] : []),
    'server'
  ];
  const child = spawn(resolvedBinary.resolvedPath, args, {
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      ...options.env,
      ...(options.socketPath?.trim() ? { HERDR_SOCKET_PATH: socketPath } : {})
    }
  });
  child.unref();

  const deadline = Date.now() + (options.waitTimeoutMs ?? 8_000);
  let lastError: unknown;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 200));
    try {
      await client.ping(1_500);
      return client;
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(
    `Timed out waiting for Herdr server socket (${socketPath}): ${lastError instanceof Error ? lastError.message : String(lastError ?? 'unreachable')}`
  );
}
