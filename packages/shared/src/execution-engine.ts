import { z } from 'zod';

export const executionEngines = ['acpx', 'herder'] as const;
export type ExecutionEngineId = (typeof executionEngines)[number];

export const DEFAULT_EXECUTION_ENGINE: ExecutionEngineId = 'acpx';

export const EXECUTION_ENGINE_CONFIG_KEY = 'execution.engine.config';

export function isExecutionEngineId(value: unknown): value is ExecutionEngineId {
  return value === 'acpx' || value === 'herder';
}

export type ExternalSessionImportMode = 'acp' | 'herder-pane' | 'none';
export type SystemPromptChannel = 'native' | 'cli-flag' | 'first-turn-prefix';
export type HerdrLaunchMode = 'herdr-native' | 'pane-shell';
export type SshRemoteConnectionState = 'connected' | 'detached' | 'reconnecting' | 'unreachable';

/**
 * Runtime metadata persisted per session for non-default or stateful execution engines
 * (e.g. Herdr workspace/pane binding, native CLI session ID, transcript sidecar source,
 * or detached SSH remote host daemon state).
 */
export interface SessionEngineMeta {
  paneId?: string;
  workspaceId?: string;
  tabId?: string;
  agentName?: string;
  agentKind?: string;
  launchMode?: HerdrLaunchMode;
  nativeSessionId?: string;
  herdrSession?: string;
  socketPath?: string;
  transcriptSource?: string;
  transcriptPath?: string;
  blocked?: boolean;
  blockedReason?: string;
  /** True when an SSH remote session is hosted by the detached remote session daemon. */
  sshDetached?: boolean;
  /** Stable per-session identifier for the remote host daemon directory/socket. */
  remoteHostId?: string;
  /** ACP session ID assigned on the remote host (used to transparently resume after daemon exit). */
  remoteAcpSessionId?: string;
  /** Local task ID currently active on the remote host (cleared once settled locally). */
  remoteTurnId?: string;
  /** Last remote event sequence durably applied into local AgentDock storage. */
  remoteSeq?: number;
  /** Current local↔remote bridge link state for SSH detached sessions. */
  remoteConnectionState?: SshRemoteConnectionState;
  /** ISO timestamp of the last confirmed heartbeat/event from the remote host. */
  remoteLastSeenAt?: string;
  /** Latest non-fatal reconnect/bridge diagnostic message. */
  remoteError?: string;
}

export const sessionEngineMetaSchema = z.object({
  paneId: z.string().optional(),
  workspaceId: z.string().optional(),
  tabId: z.string().optional(),
  agentName: z.string().optional(),
  agentKind: z.string().optional(),
  launchMode: z.enum(['herdr-native', 'pane-shell']).optional(),
  nativeSessionId: z.string().optional(),
  herdrSession: z.string().optional(),
  socketPath: z.string().optional(),
  transcriptSource: z.string().optional(),
  transcriptPath: z.string().optional(),
  blocked: z.boolean().optional(),
  blockedReason: z.string().optional(),
  sshDetached: z.boolean().optional(),
  remoteHostId: z.string().optional(),
  remoteAcpSessionId: z.string().optional(),
  remoteTurnId: z.string().optional(),
  remoteSeq: z.number().int().nonnegative().optional(),
  remoteConnectionState: z.enum(['connected', 'detached', 'reconnecting', 'unreachable']).optional(),
  remoteLastSeenAt: z.string().optional(),
  remoteError: z.string().optional()
});

/**
 * Capability matrix exposed on every session so Web UI and Lark adapters can
 * gracefully degrade features unsupported by the active execution engine.
 */
export interface EngineCapabilities {
  engine: ExecutionEngineId;
  /** Structured tool_call / tool_result cards (full in ACPX or when JSONL sidecar is active). */
  structuredTools: boolean;
  /** Structured thinking stream (full in ACPX or when JSONL sidecar is active). */
  thinkingStream: boolean;
  /** Protocol-level pre-tool permission interception & ToolRiskPolicy regex gate. */
  interactiveApproval: boolean;
  /** Dynamic model catalog discovery over ACP. */
  dynamicModels: boolean;
  /** Mid-session live model switching without restarting the session. */
  liveModelSwitch: boolean;
  /** Mid-session live reasoning effort switching without restarting the session. */
  liveReasoningSwitch: boolean;
  /** Accurate token / TPS / cost usage metrics. */
  usageMetrics: boolean;
  /** Direct attachment of Web TerminalPanel to the real Agent PTY. */
  liveTerminalAttach: boolean;
  /** Native session resume support. */
  sessionResume: boolean;
  /** Mid-turn interrupt support (ACP cancel or Herdr send_keys esc/ctrl+c). */
  midTurnInterrupt: boolean;
  /** Native non-interrupting mid-turn steering (e.g. ACP `_session/steering`). Undefined until probed on ACP. */
  midTurnSteering?: boolean;
  externalSessionImport: ExternalSessionImportMode;
  systemPromptChannel: SystemPromptChannel;
  /** True when a Herdr session is enhanced by a structured JSONL transcript sidecar. */
  transcriptSidecarActive: boolean;
  /** True when the session survives local AgentDock shutdown/restart via detached remote hosting. */
  detachedKeepalive?: boolean;
  /** Effective read-plane descriptor (e.g. 'acp', 'claude-jsonl', 'codex-jsonl', 'antigravity-jsonl', 'pty'). */
  effectiveReadMode: string;
}

export interface HerdrEngineSettings {
  /** Optional explicit Unix socket path; empty uses default (~/.config/herdr/herdr.sock or named session socket). */
  socketPath: string;
  /** Optional named Herdr session (`herdr --session <name>`). Empty shares default `~/.config/herdr/herdr.sock`. */
  sessionName: string;
  /** Binary path or command name for `herdr` CLI; defaults to `'herdr'`. */
  binaryPath: string;
  /** Enable pluggable local JSONL transcript sidecar readers (Claude/Codex/Antigravity/Gemini/OpenCode); defaults to true. */
  enableTranscriptSidecar: boolean;
  /** Automatically launch headless `herdr server` when the socket is unreachable; defaults to true. */
  autoStartServer: boolean;
}

export interface ExecutionEngineSettings {
  defaultEngine: ExecutionEngineId;
  herder: HerdrEngineSettings;
}

export const DEFAULT_HERDR_ENGINE_SETTINGS: HerdrEngineSettings = {
  socketPath: '',
  sessionName: '',
  binaryPath: 'herdr',
  enableTranscriptSidecar: true,
  autoStartServer: true
};

export const DEFAULT_EXECUTION_ENGINE_SETTINGS: ExecutionEngineSettings = {
  defaultEngine: DEFAULT_EXECUTION_ENGINE,
  herder: { ...DEFAULT_HERDR_ENGINE_SETTINGS }
};

export const herdrEngineSettingsSchema = z.object({
  socketPath: z.string().default(''),
  sessionName: z.string().default(''),
  binaryPath: z.string().trim().min(1).default('herdr'),
  enableTranscriptSidecar: z.boolean().default(true),
  autoStartServer: z.boolean().default(true)
});

export const executionEngineSettingsSchema = z.object({
  defaultEngine: z.enum(executionEngines).default(DEFAULT_EXECUTION_ENGINE),
  herder: herdrEngineSettingsSchema.default(DEFAULT_HERDR_ENGINE_SETTINGS)
});

export interface HerdrCliSupportInfo {
  agentId: string;
  herdrKind: string;
  displayName: string;
  cliCommands: string[];
  installed: boolean;
  launchMode?: HerdrLaunchMode;
  hasTranscriptSidecar: boolean;
  transcriptAdapterId?: string;
  transcriptAdapterName?: string;
  systemPromptChannel: SystemPromptChannel;
}

export type HerdrBinarySource = 'configured' | 'system' | 'managed' | 'none';

export type HerdrInstallPhase =
  | 'idle'
  | 'resolving'
  | 'downloading'
  | 'extracting'
  | 'verifying'
  | 'completed'
  | 'failed';

export interface HerdrInstallState {
  phase: HerdrInstallPhase;
  inProgress: boolean;
  /** Monotonic 0–100 progress indicator when known. */
  progress?: number;
  downloadedBytes?: number;
  totalBytes?: number;
  targetVersion?: string;
  installedPath?: string;
  installedVersion?: string;
  startedAt?: string;
  updatedAt?: string;
  finishedAt?: string;
  error?: string;
}

export interface HerdrProbeStatus {
  checkedAt: string;
  binaryPath: string;
  /** Actual executable path on disk when discovered (e.g. ~/.agentdock/bin/herdr or /opt/homebrew/bin/herdr). */
  resolvedBinaryPath?: string;
  /** Where the binary was discovered from. */
  binarySource: HerdrBinarySource;
  /** AgentDock-managed binary destination path (e.g. ~/.agentdock/bin/herdr). */
  managedBinaryPath: string;
  /** True when one-click automatic installation is supported on this host OS/architecture. */
  canAutoInstall: boolean;
  /** Explanation when automatic installation is unavailable on this platform. */
  autoInstallReason?: string;
  /** Latest known in-memory installation state (idle / resolving / downloading / extracting / verifying / completed / failed). */
  installState?: HerdrInstallState;
  binaryFound: boolean;
  binaryVersion?: string;
  socketPath: string;
  sessionName?: string;
  isolationMode: 'shared' | 'isolated' | 'custom';
  socketExists: boolean;
  reachable: boolean;
  serverVersion?: string;
  protocolVersion?: number;
  activeAgentCount?: number;
  error?: string;
}

export interface ExecutionEngineDescriptor {
  id: ExecutionEngineId;
  name: string;
  capabilities: EngineCapabilities;
}

export interface ExecutionEngineOverview {
  settings: ExecutionEngineSettings;
  engines: ExecutionEngineDescriptor[];
  herderStatus: HerdrProbeStatus;
  supportedClis: HerdrCliSupportInfo[];
  transcriptAdapters: Array<{ id: string; displayName: string; agentIds: string[] }>;
}

/**
 * Returns true if the transcriptSource identifies a structured sidecar reader
 * (as opposed to `'none'`, `'pty'`, or empty).
 */
export function isStructuredTranscriptSource(source?: string | null): boolean {
  if (!source) return false;
  const normalized = source.trim().toLowerCase();
  return Boolean(normalized) && normalized !== 'none' && normalized !== 'pty';
}

/**
 * Computes the effective EngineCapabilities matrix for a session based on its
 * locked execution engine and live metadata (e.g. whether a JSONL sidecar attached).
 */
export function resolveEngineCapabilities(
  engine: ExecutionEngineId = DEFAULT_EXECUTION_ENGINE,
  meta?: SessionEngineMeta | null,
  options?: { agentId?: string; sshHost?: string }
): EngineCapabilities {
  if (engine === 'acpx') {
    const detachedKeepalive = Boolean(options?.sshHost || meta?.sshDetached);
    return {
      engine: 'acpx',
      structuredTools: true,
      thinkingStream: true,
      interactiveApproval: true,
      dynamicModels: true,
      liveModelSwitch: true,
      liveReasoningSwitch: true,
      usageMetrics: true,
      liveTerminalAttach: false,
      sessionResume: true,
      midTurnInterrupt: true,
      externalSessionImport: 'acp',
      systemPromptChannel: 'native',
      transcriptSidecarActive: false,
      ...(detachedKeepalive ? { detachedKeepalive: true } : {}),
      effectiveReadMode: 'acp'
    };
  }
  const sidecarActive = isStructuredTranscriptSource(meta?.transcriptSource);
  const agentId = (options?.agentId ?? meta?.agentKind ?? '').trim().toLowerCase();
  const systemPromptChannel: SystemPromptChannel = (agentId === 'claude' || agentId === 'omp') ? 'cli-flag' : 'first-turn-prefix';
  return {
    engine: 'herder',
    structuredTools: sidecarActive,
    thinkingStream: sidecarActive,
    interactiveApproval: false,
    dynamicModels: false,
    liveModelSwitch: false,
    liveReasoningSwitch: false,
    usageMetrics: sidecarActive,
    liveTerminalAttach: true,
    sessionResume: true,
    midTurnInterrupt: true,
    midTurnSteering: false,
    externalSessionImport: 'herder-pane',
    systemPromptChannel,
    transcriptSidecarActive: sidecarActive,
    effectiveReadMode: sidecarActive ? meta!.transcriptSource! : 'pty'
  };
}

/**
 * Three-level engine inheritance:
 * 1) Explicit per-session engine (locked on creation)
 * 2) Per-Agent override (`AgentConfig.engine`)
 * 3) Global default (`ExecutionEngineSettings.defaultEngine`, defaulting to `'acpx'`)
 */
export function resolveEffectiveEngine(input: {
  sessionEngine?: ExecutionEngineId | null;
  agentEngine?: ExecutionEngineId | null;
  defaultEngine?: ExecutionEngineId | null;
}): ExecutionEngineId {
  if (isExecutionEngineId(input.sessionEngine)) return input.sessionEngine;
  if (isExecutionEngineId(input.agentEngine)) return input.agentEngine;
  if (isExecutionEngineId(input.defaultEngine)) return input.defaultEngine;
  return DEFAULT_EXECUTION_ENGINE;
}

export function normalizeExecutionEngineSettings(raw: unknown, fallback: ExecutionEngineSettings = DEFAULT_EXECUTION_ENGINE_SETTINGS): ExecutionEngineSettings {
  if (!raw || typeof raw !== 'object') {
    return {
      defaultEngine: fallback.defaultEngine,
      herder: { ...fallback.herder }
    };
  }
  const obj = raw as Record<string, unknown>;
  const rawHerder = obj.herder && typeof obj.herder === 'object' ? obj.herder as Record<string, unknown> : {};
  const defaultEngine = isExecutionEngineId(obj.defaultEngine) ? obj.defaultEngine : fallback.defaultEngine;
  const socketPath = typeof rawHerder.socketPath === 'string' ? rawHerder.socketPath.trim() : fallback.herder.socketPath;
  const sessionName = typeof rawHerder.sessionName === 'string'
    ? rawHerder.sessionName.trim().replace(/[^A-Za-z0-9._-]/g, '')
    : fallback.herder.sessionName;
  const binaryPath = typeof rawHerder.binaryPath === 'string' && rawHerder.binaryPath.trim()
    ? rawHerder.binaryPath.trim()
    : fallback.herder.binaryPath;
  const enableTranscriptSidecar = typeof rawHerder.enableTranscriptSidecar === 'boolean'
    ? rawHerder.enableTranscriptSidecar
    : fallback.herder.enableTranscriptSidecar;
  const autoStartServer = typeof rawHerder.autoStartServer === 'boolean'
    ? rawHerder.autoStartServer
    : fallback.herder.autoStartServer;
  return {
    defaultEngine,
    herder: {
      socketPath,
      sessionName,
      binaryPath,
      enableTranscriptSidecar,
      autoStartServer
    }
  };
}

export type HerdrBlockedKind = 'trust_folder' | 'cli_update' | 'confirm' | 'login' | 'unknown';
export type HerdrBlockedTier = 'semantic' | 'terminal';

export interface HerdrBlockedSummary {
  kind: HerdrBlockedKind;
  /** Tier A ('semantic'): native inline semantic confirmation; Tier B ('terminal'): live terminal takeover. */
  tier: HerdrBlockedTier;
  /** Compact 2~4 line cleaned tail preview of the real terminal screen (when available). */
  previewLines: string[];
  /** Non-generic CLI prompt subtitle if distinct from previewLines. */
  specificTitle?: string;
  /** Extracted workspace/folder path for `trust_folder` prompts (falls back to session cwd if supplied). */
  folderPath?: string;
  /** Extracted compact version summary for `cli_update` prompts (e.g. `0.117.0 -> 0.118.0`). */
  versionHint?: string;
  /** Extracted crisp 1-line description for `confirm` prompts without menu/hotkey boilerplate. */
  confirmDetail?: string;
}

// eslint-disable-next-line no-control-regex
const HERDR_ANSI_ESCAPE_RE = /(?:\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_])/g;
const HERDR_DECORATIVE_LINE_RE = /^[\s─━═┄┅┈┉╭╮╰╯┌┐└┘├┤┬┴┼│┃\-_=•·*]+$/;
const HERDR_GENERIC_BLOCKED_TITLE_RE = /^(?:agent\s*等待终端交互|cli\s*等待(?:目录信任|权限审批|y\/n|终端交互)|trae\s*cli\s*等待登录|waiting for interactive terminal|cli requires (?:login|sign-in)|workspace trust confirmation|permission confirmation|interactive confirmation|terminal awaiting|cli update prompt)/i;
const HERDR_MENU_OPTION_LINE_RE = /^\s*(?:[❯›>▸▶●→*]\s*)?\d+[.)]\s+\S/;
const HERDR_CURSOR_OPTION_LINE_RE = /^\s*[❯›▸▶●→]\s+\S/;
const HERDR_FOOTER_HINT_LINE_RE = /^(?:enter\s+to\s+(?:confirm|select)|press\s+enter|esc\s+to\s+(?:cancel|exit|skip)|use\s+(?:arrow|↑|↓))/i;
const HERDR_PATH_RE = /(?:~\/[^\s'"`)\],;]+|\/(?:Users|home|tmp|var|opt|private|Volumes|workspace|root|etc|srv|mnt)\/[^\s'"`)\],;]+|\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+|[A-Za-z]:\\[^\s'"`)\],;]+)/;
const HERDR_VERSION_TRANSITION_RE = /(v?\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9.]+)?)\s*(?:->|→|=>|\bto\b)\s*(v?\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9.]+)?)/i;
const HERDR_VERSION_SINGLE_RE = /\b(v?\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?)\b/;

function stripHerdrAnsi(input: string): string {
  return input.replace(HERDR_ANSI_ESCAPE_RE, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function herderBlockedTierForKind(kind: HerdrBlockedKind): HerdrBlockedTier {
  return kind === 'trust_folder' || kind === 'cli_update' || kind === 'confirm'
    ? 'semantic'
    : 'terminal';
}

export function classifyHerderBlockedKind(title?: string | null, preview?: string | null): HerdrBlockedKind {
  const combined = `${stripHerdrAnsi(title ?? '')}\n${stripHerdrAnsi(preview ?? '')}`;
  if (/\b(?:login|log in|sign in|authenticate|oauth|device code|browser login|paste your\b.*(?:token|key|code)|api key|anthropic_api_key|openai_api_key)\b|登录|认证/i.test(combined)) {
    return 'login';
  }
  if (/\b(?:trust this (?:folder|workspace|directory)|trust the files|trust folder|workspace trust|safety check|do you trust)\b|目录信任|信任(?:此|该)?(?:目录|文件夹|工作区)/i.test(combined)) {
    return 'trust_folder';
  }
  if (/\b(?:update available|new version|upgrade\b|skip update|update now|continue without updating|release notes)\b|更新提示|版本更新|新版本可用|升级/i.test(combined)) {
    return 'cli_update';
  }
  if (
    /\b(?:approve|allow (?:running|editing|creating|executing|command|tool|this)|permissions?|bypass permissions|confirm tool|run command|do you want to (?:proceed|continue|run|allow|create|edit|delete))\b|权限审批|权限确认|操作权限|确认执行/i.test(combined)
    || /\[(?:y\/n|Y\/n|y\/N|yes\/no)\]|\((?:y\/n|Y\/n|y\/N)\)/i.test(combined)
  ) {
    return 'confirm';
  }
  return 'unknown';
}

export function isGenericHerderBlockedTitle(title?: string | null): boolean {
  const trimmed = stripHerdrAnsi(title ?? '').trim();
  if (!trimmed) return true;
  return HERDR_GENERIC_BLOCKED_TITLE_RE.test(trimmed);
}

function cleanBlockedLines(raw?: string | null): string[] {
  if (!raw) return [];
  return stripHerdrAnsi(raw)
    .split('\n')
    .map(line => {
      const expanded = line.replace(/\t/g, '  ').trimEnd();
      const boxed = expanded.match(/^\s*[│┃](.*)[│┃]\s*$/);
      return (boxed ? boxed[1]! : expanded).trimEnd();
    })
    .filter(line => {
      const trimmed = line.trim();
      return trimmed.length > 0 && !HERDR_DECORATIVE_LINE_RE.test(trimmed);
    });
}

function extractFolderPathHint(lines: string[], title: string, fallbackCwd?: string | null): string | undefined {
  for (const candidate of [...lines, title]) {
    const trimmed = candidate.trim();
    if (!trimmed || /^https?:\/\//i.test(trimmed)) continue;
    const withoutUrls = trimmed.replace(/https?:\/\/\S+/gi, ' ');
    const match = withoutUrls.match(HERDR_PATH_RE);
    if (match?.[0]) {
      return match[0].replace(/[.,;:!?]+$/, '');
    }
  }
  const cwd = fallbackCwd?.trim();
  return cwd || undefined;
}

const HERDR_UPDATE_VERSION_LINE_RE = /\b(?:update\s+available|new\s+version|upgrade\b|available\b)\b|新版本|版本更新|升级/i;

function extractVersionHint(lines: string[], title: string): string | undefined {
  const combined = [...lines, title].join('\n');
  const transition = combined.match(HERDR_VERSION_TRANSITION_RE);
  if (transition?.[1] && transition[2]) {
    return `${transition[1]} -> ${transition[2]}`;
  }
  // Prefer a version mentioned on an explicit "Update available / New version" line
  // over an already-installed changelog version earlier in the startup banner (e.g. "Updated to v19.8.6").
  for (const line of [...lines, title]) {
    if (!HERDR_UPDATE_VERSION_LINE_RE.test(line)) continue;
    const matched = line.match(HERDR_VERSION_SINGLE_RE);
    if (matched?.[1]) return matched[1];
  }
  const single = combined.match(HERDR_VERSION_SINGLE_RE);
  return single?.[1] || undefined;
}

function extractConfirmDetail(lines: string[], cleanedTitle: string): string | undefined {
  const bypassWarning = lines.find(line => /\bBypass Permissions mode\b/i.test(line) && !HERDR_MENU_OPTION_LINE_RE.test(line.trim()));
  if (bypassWarning) return bypassWarning.trim().length > 160 ? `${bypassWarning.trim().slice(0, 159)}…` : bypassWarning.trim();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (HERDR_MENU_OPTION_LINE_RE.test(trimmed) || HERDR_CURSOR_OPTION_LINE_RE.test(trimmed)) continue;
    if (HERDR_FOOTER_HINT_LINE_RE.test(trimmed)) continue;
    if (isGenericHerderBlockedTitle(trimmed)) continue;
    return trimmed.length > 160 ? `${trimmed.slice(0, 159)}…` : trimmed;
  }
  if (cleanedTitle && !isGenericHerderBlockedTitle(cleanedTitle)) {
    return cleanedTitle.length > 160 ? `${cleanedTitle.slice(0, 159)}…` : cleanedTitle;
  }
  return undefined;
}

/**
 * Extracts up to `maxLines` (default 4) crisp tail lines from a real CLI blocked screen snapshot,
 * stripping ANSI codes, box-drawing rules, and shared leading indentation while preserving relative alignment.
 */
export function extractHerderBlockedPreviewLines(preview?: string | null, maxLines = 4): string[] {
  const rawLines = cleanBlockedLines(preview);
  if (!rawLines.length) return [];
  const tail = rawLines.slice(-Math.max(1, maxLines));
  const minIndent = tail.reduce((min, line) => {
    const match = line.match(/^\s*/);
    const indent = match ? match[0].length : 0;
    return Math.min(min, indent);
  }, Number.POSITIVE_INFINITY);
  const shift = Number.isFinite(minIndent) ? minIndent : 0;
  return tail.map(line => {
    const dedented = shift > 0 ? line.slice(shift) : line;
    return dedented.length > 160 ? `${dedented.slice(0, 159)}…` : dedented;
  });
}

export function summarizeHerderBlockedPrompt(input: {
  title?: string | null;
  preview?: string | null;
  cwd?: string | null;
  maxPreviewLines?: number;
}): HerdrBlockedSummary {
  const kind = classifyHerderBlockedKind(input.title, input.preview);
  const tier = herderBlockedTierForKind(kind);
  const allCleanLines = cleanBlockedLines(input.preview);
  const previewLines = extractHerderBlockedPreviewLines(input.preview, input.maxPreviewLines ?? 4);
  const cleanedTitle = stripHerdrAnsi(input.title ?? '').replace(/\s+/g, ' ').trim();
  const isGeneric = isGenericHerderBlockedTitle(cleanedTitle);
  const previewJoined = previewLines.join('\n').toLowerCase();
  const duplicateOfPreview = Boolean(cleanedTitle) && previewJoined.includes(cleanedTitle.toLowerCase());
  const specificTitle = !isGeneric && !duplicateOfPreview
    ? (cleanedTitle.length > 180 ? `${cleanedTitle.slice(0, 179)}…` : cleanedTitle)
    : undefined;
  const folderPath = kind === 'trust_folder'
    ? extractFolderPathHint(allCleanLines, cleanedTitle, input.cwd)
    : undefined;
  const versionHint = kind === 'cli_update'
    ? extractVersionHint(allCleanLines, cleanedTitle)
    : undefined;
  const confirmDetail = kind === 'confirm'
    ? extractConfirmDetail(allCleanLines, cleanedTitle)
    : undefined;
  return {
    kind,
    tier,
    previewLines,
    ...(specificTitle ? { specificTitle } : {}),
    ...(folderPath ? { folderPath } : {}),
    ...(versionHint ? { versionHint } : {}),
    ...(confirmDetail ? { confirmDetail } : {})
  };
}
