import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  classifyHerderBlockedKind,
  summarizeHerderBlockedPrompt,
  type AgentConfig,
  type EventType,
  type HerdrEngineSettings,
  type HerdrLaunchMode,
  type SessionEngineMeta
} from '@agent-dock/agent-dock-shared';
import { planSemanticBlockedKeys } from './blocked-resolver.js';
import {
  buildHerdrAgentArgs,
  buildPaneShellLaunchCommand,
  ensureHerdrServer,
  isShellSafeInlineArg,
  lookupHerdrCliDefinition,
  resolveHerdrAgentKind,
  resolveHerdrLaunchMode
} from './catalog.js';
import {
  resolveHerdrSocketPath,
  type HerdrAgentInfo,
  type HerdrAgentStatus,
  type HerdrEventEnvelope,
  type HerdrPaneAgentStatusChangedData,
  type HerdrPaneClosedData,
  type HerdrPaneExitedData
} from './protocol.js';
import { diffTerminalSnapshot, extractFinalPtyAnswer, sanitizePtyPreviewDelta } from './pty-extractor.js';
import { HerdrRpcError, HerdrSocketClient, type HerdrEventSubscription } from './socket-client.js';
import {
  defaultTranscriptReaderRegistry,
  extractNativeSessionIdFromTranscriptPath,
  TranscriptFileTailer,
  type TranscriptReaderRegistry,
  type TranscriptSidecarAdapter
} from './transcript-sidecar.js';

export interface HerdrDriverEvent {
  type: EventType | 'session_title' | 'turn_usage' | 'engine_meta';
  data: any;
  raw?: string;
}

export interface HerdrAgentDriverOptions {
  sessionId: string;
  settings: HerdrEngineSettings;
  initialMeta?: SessionEngineMeta | null;
  resumeSessionId?: string;
  onEvent(event: HerdrDriverEvent): void;
  onExit?(code: number | null): void;
  /** Optional custom client injection (mainly for tests). */
  client?: HerdrSocketClient;
  /** Optional custom transcript sidecar registry. */
  transcriptRegistry?: TranscriptReaderRegistry;
  /** Polling interval in ms during active turns for incremental terminal/sidecar updates. Default 350ms. */
  pollIntervalMs?: number;
  /** Optional home directory override for transcript discovery in tests. */
  homeDir?: string;
  /** Optional explicit turn timeout in ms (defaults to agent.timeout * 1000). */
  turnTimeoutMs?: number;
  /** Optional explicit idle timeout in ms while sidecar tool calls are open (defaults to max(turnTimeoutMs, 30m)). */
  toolCallIdleTimeoutMs?: number;
  /** Optional settle delay in ms before sending CLI command into a fresh `pane-shell` pane. Default 200ms. */
  paneShellSettleMs?: number;
  /** Optional startup wait budget in ms for `pane-shell` CLI boot output. Default 2500ms. */
  paneShellStartupTimeoutMs?: number;
}

type SidecarTurnGate = 'open' | 'awaiting_prompt' | 'foreign_turn' | 'matched';

interface ActiveTurnContext {
  rawPrompt: string;
  prompt: string;
  baselineSnapshot: string;
  lastPolledSnapshot: string;
  lastPolledPaneScreen: string;
  lastEmittedTerminalDelta: string;
  lastActivityAtMs: number;
  lastBusyAtMs?: number;
  promptSubmitted: boolean;
  promptSubmittedAtMs: number;
  sawWorking: boolean;
  syncedBlockedMeta?: boolean;
  initialCompletionSeq?: number;
  sidecarTurnGate: SidecarTurnGate;
  sidecarMatchedOwnPrompt: boolean;
  droppedStaleSidecarEvents: number;
  sidecarEmittedAssistantActivity: boolean;
  sidecarEmittedText: boolean;
  sidecarSawToolActivity: boolean;
  sidecarEmittedTextAfterLastTool: boolean;
  openSidecarToolIds: Set<string>;
  interrupted: boolean;
  resolve(): void;
  reject(error: Error): void;
  pollTimer?: ReturnType<typeof setInterval>;
  idleConfirmTimer?: ReturnType<typeof setTimeout>;
  timeoutTimer?: ReturnType<typeof setInterval>;
}

/** 工具调用执行期间 Agent 在等结果，不属于“无活动”；用更长的一档避免长构建被误杀。 */
const TOOL_CALL_IDLE_TIMEOUT_MS = 30 * 60_000;

const ACTIVE_WORKING_SPINNER_RE = /(?:[•·⎋⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷◐◓◑◒◔◕]\s*(?:Working|Generating|Thinking|Running|Reading|Searching|Exploring|Editing|Writing|Planning|Analyzing|Updating|Installing|Building|Testing|Checking|Loading|Connecting|Retrying|Waiting|Compacting)\b|(?:^|\s)[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷]\s*\d+(?:\.\d+)?[smh]\b|\besc to interrupt\b)/i;
const MODAL_FOOTER_LINE_RE = /\benter\s+to\s+(?:confirm|select|continue)\b/i;
const ACTIVE_SPINNER_TAIL_RE = /(?:[•·⎋⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷◐◓◑◒◔◕]\s*(?:Working|Generating|Thinking|Running|Reading|Searching|Exploring|Editing|Writing|Planning|Analyzing|Updating|Installing|Building|Testing|Checking|Loading|Connecting|Retrying|Waiting|Compacting)\b|(?:^|\s)[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷]\s*\d+(?:\.\d+)?[smh]\b|esc to (?:interrupt|cancel))/i;
const HERDR_NAVIGATION_ONLY_KEYS = new Set(['up', 'down', 'left', 'right', 'tab', 'shift+tab', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright']);
const BOX_RULE_LINE_RE = /^[─━═┄┅┈┉\-_=]{4,}$/;
const SHELL_PROMPT_TAIL_RE = /^(?:[\w.-]+@[\w.-]+(?::?[^\s]*)?|[\w.-]+:[^\s]*)?(?:\s+[^\s%$#]+){0,8}\s*[%$#]$|^[%$#]$/;
const COMPLETED_TURN_FOOTER_RE = /(?:⏱\s*\d+(?:\.\d+)?[smh]\b|\btok\s+this\s+turn\b|^\*\s+(?:Crunched|Worked|Cooked|Churned|Baked|Brewed|Cogitated|Sautéed)\s+for\s+\d+[smh]\b|^Worked\s+for\s+\d+[smh]\b)/i;
const UPDATE_BANNER_LINE_RE = /\b(?:Update available\b|Skip update\b|Skip until next version\b|Continue without updating\b|New version available\b|New version\s+v?\d+\.\d+)/i;
const INTERACTIVE_UPDATE_ACTION_RE = /\b(?:Skip update\b|Skip until next version\b|Continue without updating\b|Update now\b|Install update\b|Enter to (?:confirm|select|continue|skip)|Press Enter|Esc to (?:cancel|exit|skip))\b|\[(?:y\/n|Y\/n|y\/N|yes\/no)\]|\((?:y\/n|Y\/n|y\/N)\)/i;
const NUMBERED_MENU_OPTION_RE = /^\s*(?:[❯›>▸▶●→*]\s*)?\d+[.)]\s+\S/;
const CURSOR_MENU_OPTION_RE = /^\s*[❯›▸▶●→]\s+\S/;

function normalizePromptTextForTurnMatch(text: string): string {
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Matches a JSONL transcript `user_turn` prompt against the active AgentDock turn prompt.
 * Prevents foreign/stale turns (e.g. a user typing `hi>` in Live Terminal or a late-flushed
 * previous turn) from leaking into the wrong AgentDock turn while handling systemPrompt prefixes.
 */
export function userTurnMatchesPrompt(
  transcriptUserText: string,
  rawPrompt: string,
  effectivePrompt: string = rawPrompt
): boolean {
  const cand = normalizePromptTextForTurnMatch(transcriptUserText);
  if (!cand) return false;
  const raw = normalizePromptTextForTurnMatch(rawPrompt);
  const eff = normalizePromptTextForTurnMatch(effectivePrompt);
  if (!raw && !eff) return false;
  if (cand === raw || cand === eff) return true;
  if (raw.length >= 4 && cand.includes(raw)) return true;
  if (eff.length >= 4 && cand.includes(eff)) return true;
  if (cand.length >= 24 && (eff.includes(cand) || raw.includes(cand))) return true;
  if (raw.length > 0 && raw.length < 4) {
    const cleanedLines = transcriptUserText
      .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '\n')
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean);
    if (cleanedLines.length > 0 && cleanedLines[cleanedLines.length - 1] === raw) return true;
  }
  return false;
}

function isNavigationOnlyKeys(keys: string[]): boolean {
  return keys.length > 0 && keys.every(k => HERDR_NAVIGATION_ONLY_KEYS.has(k.trim().toLowerCase()));
}

function extractBlockedPanePreview(snapshot?: string): string | undefined {
  if (!snapshot) return undefined;
  const lines = snapshot
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map(l => l.trimEnd())
    .filter(l => {
      const trimmed = l.trim();
      return trimmed.length > 0 && !BOX_RULE_LINE_RE.test(trimmed);
    });
  if (!lines.length) return undefined;
  // 默认只带菜单附近的 8 行，避免把上一轮输出带进卡片。
  // 但 Claude 的 Bypass Permissions 警告是一整段说明，关键行在菜单上方 7~10 行；
  // 只截 8 行会从「commands.」这种半句开始，卡片细节就变成一句无意义的 “commands.”。
  // 这里对这类长警告保留从标题行开始的完整上下文。
  const warningIndex = lines.slice(-24).findIndex(line => /\bBypass Permissions mode\b/i.test(line));
  const start = warningIndex >= 0
    ? Math.max(0, lines.length - 24 + warningIndex - 1)
    : Math.max(0, lines.length - 8);
  const tail = lines.slice(start).join('\n').trim();
  return tail.length > 1200 ? `…\n${tail.slice(-1198)}` : tail;
}

/**
 * 归一化终端画面用于「已解决阻塞」比对：忽略行尾空白、空行和光标前缀，
 * 这样用户在菜单里上下移动光标不会让旧的已解决画面看起来像新画面。
 */
function blockedScreenSignature(snapshot?: string): string {
  if (!snapshot) return '';
  return snapshot
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => line.trim().replace(/^[>›❯▸]\s*/, ''))
    .filter(Boolean)
    .join('\n');
}

const PANE_SHELL_BLOCKED_PATTERNS: ReadonlyArray<{ re: RegExp; reason: string }> = [
  { re: /\bLogin to TRAE CLI\b|\b(?:Sign[ -]?in|Log ?in) (?:to|with)\b|\bSelect (?:a )?login method\b|\bChoose (?:a )?login method\b|\bPaste your\b/i, reason: 'CLI requires sign-in in Live Terminal' },
  { re: /\bDo you trust (?:this (?:folder|workspace|directory)|the files in this folder)\b/i, reason: 'Workspace trust confirmation required' },
  { re: /\bClaude Code running in Bypass Permissions mode\b|\bBypass Permissions mode\b/i, reason: 'Permission confirmation required' },
  { re: /\b(?:Waiting for user confirmation|Approve tool call|Allow (?:running|editing|creating|executing))\b/i, reason: 'Permission confirmation required' },
  { re: /\[(?:y\/n|Y\/n|y\/N)\]\s*$/m, reason: 'Interactive confirmation required' }
];

function isActiveSpinnerVisible(snapshot: string, strictWorkingOnly = false): boolean {
  if (!snapshot) return false;
  const tailLines = snapshot
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .slice(-8);
  const pattern = strictWorkingOnly ? ACTIVE_WORKING_SPINNER_RE : ACTIVE_SPINNER_TAIL_RE;
  return tailLines.some(line => !MODAL_FOOTER_LINE_RE.test(line) && pattern.test(line));
}

/**
 * Distinguishes a real blocking CLI update dialog (e.g. Codex `Update available! / 1. Update now / 2. Skip`)
 * from a passive informational startup banner (e.g. OMP `Update Available / New version 19.8.14 is available. Run: omp update`).
 */
function hasInteractiveCliUpdatePrompt(tailLines: string[]): boolean {
  const recent = tailLines.slice(-10);
  let bannerIdx = -1;
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    if (UPDATE_BANNER_LINE_RE.test(recent[i]!)) {
      bannerIdx = i;
      break;
    }
  }
  if (bannerIdx < 0) return false;
  const afterBanner = recent.slice(bannerIdx);
  // If a completed-turn footer appeared below the banner, the banner is stale scrollback.
  if (afterBanner.some(line => COMPLETED_TURN_FOOTER_RE.test(line))) return false;
  const joined = afterBanner.join('\n');
  if (INTERACTIVE_UPDATE_ACTION_RE.test(joined)) return true;
  const numberedOptions = afterBanner.filter(line => NUMBERED_MENU_OPTION_RE.test(line));
  if (numberedOptions.length >= 2) return true;
  const cursorOptions = afterBanner.filter(line => CURSOR_MENU_OPTION_RE.test(line));
  return cursorOptions.length >= 1 && afterBanner.length - cursorOptions.length <= 4;
}

export function detectPaneShellBlockedReason(snapshot: string): string | undefined {
  if (!snapshot) return undefined;
  // An actively spinning CLI (`⎋ Working…`, `⠋ 0s`, `◔ Reading...`) is processing a turn, not blocked on a modal.
  if (isActiveSpinnerVisible(snapshot, true)) return undefined;
  const tailLines = snapshot
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .slice(-14);
  // CLI 退出后，旧 TUI 画面还留在 scrollback 里，最后一行已经回到 shell 提示符。
  // 如果继续按画面文字判定，会把「用户刚取消」的旧弹窗重新当成新阻塞，反复弹卡。
  if (tailLines.length && SHELL_PROMPT_TAIL_RE.test(tailLines[tailLines.length - 1]!)) return undefined;
  const tail = tailLines.join('\n');
  if (!tail) return undefined;
  for (const item of PANE_SHELL_BLOCKED_PATTERNS) {
    if (item.re.test(tail)) return item.reason;
  }
  if (hasInteractiveCliUpdatePrompt(tailLines)) {
    return 'CLI update prompt';
  }
  return undefined;
}

function isUnsupportedHerdrKindError(error: unknown): boolean {
  if (!(error instanceof HerdrRpcError)) return false;
  return /unknown variant|unsupported.*kind|invalid.*kind/i.test(error.message)
    || error.code === 'unsupported_agent'
    || error.code === 'invalid_params';
}

/** Agent 被用户取消启动弹窗后退出时，Herdr 侧会报 target/pane 不存在。 */
function isAgentGoneError(error: unknown): boolean {
  if (!(error instanceof HerdrRpcError)) return false;
  return ['agent_not_found', 'pane_not_found', 'target_not_found'].includes(error.code)
    || /agent target .* not found|unknown (?:agent|pane|target)/i.test(error.message);
}

/**
 * Herdr Direct-CLI Agent Driver.
 *
 * Dual-layer read plane:
 * 1) Universal control + PTY read plane (`agent.prompt` + `events.subscribe` + `agent.read(recent_unwrapped)`
 *    + live terminal attach): works out of the box for ALL 23+ Herdr native CLIs.
 * 2) Pluggable structured JSONL transcript sidecar (`TranscriptReaderRegistry`): automatically upgrades
 *    Claude Code, Codex, Antigravity (`agy`), Gemini CLI, OpenCode, etc. with full thinking/tools/usage,
 *    while seamlessly falling back to clean PTY extraction for any CLI without a local JSONL log.
 */
export class HerdrAgentDriver {
  private client?: HerdrSocketClient;
  private subscription?: HerdrEventSubscription;
  private meta: SessionEngineMeta;
  private started = false;
  private stopped = false;
  private firstTurnSent = false;
  private startedAtMs = Date.now();
  private activeTurn?: ActiveTurnContext;
  private activeBlockedPermissionId?: string;
  private lastBlockedPreview?: string;
  /** 用户通过卡片解决过的阻塞画面签名；终端还没重绘前不要重复弹同一张卡。 */
  private dismissedBlockedScreen?: string;
  /** 本轮是否由用户拒绝了启动弹窗（信任/登录/Bypass 等），用于把随后的 CLI 退出收成「已中断」。 */
  private rejectedBlockedPrompt = false;
  private blockedInspectInFlight = false;
  private lastKeysSentAtMs = 0;
  private needsInputLineClear = false;
  private sidecarAdapter?: TranscriptSidecarAdapter;
  private sidecarTailer?: TranscriptFileTailer;
  private sidecarChain: Promise<void> = Promise.resolve();
  private excludedSidecarFiles?: Set<string>;
  private readonly unblockWaiters = new Set<() => void>();
  private paneShellBlockedTimer?: ReturnType<typeof setInterval>;
  private systemPromptFilePath?: string;
  private readonly transcriptRegistry: TranscriptReaderRegistry;
  private readonly pollIntervalMs: number;

  constructor(
    private readonly agent: AgentConfig,
    private readonly options: HerdrAgentDriverOptions
  ) {
    this.transcriptRegistry = options.transcriptRegistry ?? defaultTranscriptReaderRegistry;
    this.pollIntervalMs = options.pollIntervalMs ?? 350;
    const herdrKind = resolveHerdrAgentKind(agent);
    const launchMode: HerdrLaunchMode = options.initialMeta?.launchMode ?? resolveHerdrLaunchMode(agent);
    const socketPath = resolveHerdrSocketPath({
      socketPath: options.settings.socketPath,
      sessionName: options.settings.sessionName
    });
    this.meta = {
      ...(options.initialMeta ?? {}),
      agentKind: options.initialMeta?.agentKind ?? herdrKind,
      launchMode,
      herdrSession: options.settings.sessionName || undefined,
      socketPath,
      transcriptSource: options.initialMeta?.transcriptSource ?? 'pty'
    };
    if (options.settings.enableTranscriptSidecar !== false) {
      this.sidecarAdapter = this.transcriptRegistry.getForAgent(agent.id)
        ?? this.transcriptRegistry.getForAgent(herdrKind);
    }
  }

  private isPaneShellMode(): boolean {
    return this.meta.launchMode === 'pane-shell';
  }

  private async readCurrentPaneText(): Promise<string> {
    if (!this.client) return '';
    if (this.isPaneShellMode()) {
      if (!this.meta.paneId) return '';
      const read = await this.client.paneRead({
        pane_id: this.meta.paneId,
        source: 'recent_unwrapped',
        format: 'text',
        strip_ansi: true
      });
      return read.text;
    }
    const read = await this.client.agentRead({
      target: this.targetName(),
      source: 'recent_unwrapped',
      format: 'text',
      strip_ansi: true
    });
    return read.text;
  }

  /**
   * 读取真实终端画面，专门用于拦截检测。
   *
   * Herdr-native 的 `agent.read` 只返回 Agent 视角的增量文本；CLI 的登录菜单、目录信任、
   * 更新提示这类「还没进入对话」的 TUI 画面只存在于 pane 里。只看 agent 文本会把
   * Claude Code 的 `Select login method:` 误判成「思考中」，让会话无限卡住。
   */
  private async readPaneScreenForBlocked(): Promise<string> {
    if (!this.client || !this.meta.paneId) return '';
    try {
      const read = await this.client.paneRead({
        pane_id: this.meta.paneId,
        source: 'recent_unwrapped',
        format: 'text',
        strip_ansi: true
      });
      return read.text;
    } catch {
      return '';
    }
  }

  private async readCurrentPaneTextWithTimeout(timeoutMs = 350): Promise<string> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.readCurrentPaneText().catch(() => ''),
        new Promise<string>(resolve => {
          timer = setTimeout(() => resolve(''), timeoutMs);
          timer.unref?.();
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  getEngineMeta(): SessionEngineMeta {
    return { ...this.meta };
  }

  private emitMeta(patch: Partial<SessionEngineMeta>) {
    let changed = false;
    const next: SessionEngineMeta = { ...this.meta };
    for (const [key, value] of Object.entries(patch) as Array<[keyof SessionEngineMeta, unknown]>) {
      if ((next as Record<string, unknown>)[key] !== value) {
        (next as Record<string, unknown>)[key] = value;
        changed = true;
      }
    }
    this.meta = next;
    if (changed) {
      this.options.onEvent({ type: 'engine_meta', data: { ...this.meta } });
    }
  }

  private targetName(): string {
    return this.meta.agentName ?? this.meta.paneId ?? `agentdock-${this.options.sessionId.slice(0, 16)}`;
  }

  private buildLaunchEnv(): Record<string, string> {
    const merged: Record<string, string> = {};
    for (const [key, value] of Object.entries(this.agent.env ?? {})) {
      if (typeof value === 'string') merged[key] = value;
    }
    merged.agentdock_session_id = this.options.sessionId;
    if (!merged.PATH && process.env.PATH) merged.PATH = process.env.PATH;
    // Wide terminal columns reduce soft/hard wrapping of XML interactive tags in PTY fallback mode.
    if (!merged.COLUMNS) merged.COLUMNS = '200';
    return merged;
  }

  private async startAgentInPaneWithShellRetry(
    client: HerdrSocketClient,
    params: { name: string; kind: string; pane_id: string; args: string[]; timeout_ms: number }
  ): Promise<{ agent: HerdrAgentInfo; argv: string[] }> {
    const deadline = Date.now() + 12_000;
    while (true) {
      try {
        return await client.agentStart(params);
      } catch (error) {
        const isBusy = error instanceof HerdrRpcError && error.code === 'agent_pane_busy';
        if (!isBusy || Date.now() >= deadline) throw error;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    }
  }

  private async waitForAgentInteractiveReady(
    client: HerdrSocketClient,
    initial: HerdrAgentInfo,
    timeoutMs = 25_000
  ): Promise<HerdrAgentInfo> {
    if (!initial.launch_pending || initial.interactive_ready) return initial;
    let latest = initial;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !this.stopped) {
      await new Promise(resolve => setTimeout(resolve, 300));
      try {
        latest = await client.agentGet(initial.pane_id);
        if (
          latest.interactive_ready
          || (!latest.launch_pending && (latest.agent_status === 'idle' || latest.agent_status === 'done'))
          || latest.agent_status === 'blocked'
        ) {
          return latest;
        }
      } catch {
        // Keep waiting while Herdr initializes the launched CLI process
      }
    }
    return latest;
  }

  private notifyUnblockWaiters(): void {
    if (!this.unblockWaiters.size) return;
    const waiters = [...this.unblockWaiters];
    this.unblockWaiters.clear();
    for (const wake of waiters) wake();
  }

  private async waitForPaneShellStartup(
    client: HerdrSocketClient,
    paneId: string,
    baselineText: string,
    launchCmd: string
  ): Promise<string> {
    const budgetMs = this.options.paneShellStartupTimeoutMs ?? 5_000;
    const deadline = Date.now() + budgetMs;
    let latest = baselineText;
    let lastRealChangeAt = 0;
    const trimmedLaunch = launchCmd.trim();
    const hasRealCliOutput = (text: string): boolean => {
      const diff = diffTerminalSnapshot(baselineText, text);
      if (!diff) return false;
      const meaningfulLines = diff
        .split('\n')
        .map(l => l.trim())
        .filter(Boolean)
        .filter(line => line !== trimmedLaunch && !line.endsWith(trimmedLaunch));
      return meaningfulLines.length > 0;
    };

    while (Date.now() < deadline && !this.stopped) {
      await new Promise(resolve => setTimeout(resolve, Math.min(180, Math.max(25, this.pollIntervalMs))));
      if (this.stopped) break;
      try {
        const read = await client.paneRead({
          pane_id: paneId,
          source: 'recent_unwrapped',
          format: 'text',
          strip_ansi: true
        });
        const realOutput = hasRealCliOutput(read.text);
        if (read.text !== latest) {
          latest = read.text;
          if (realOutput) lastRealChangeAt = Date.now();
        }
        if (detectPaneShellBlockedReason(latest)) return latest;
        if (realOutput && !isActiveSpinnerVisible(latest) && lastRealChangeAt > 0 && Date.now() - lastRealChangeAt >= 320) {
          return latest;
        }
      } catch {
        break;
      }
    }
    return latest;
  }

  private async launchPaneShellCli(
    client: HerdrSocketClient,
    paneId: string,
    args: string[]
  ): Promise<{ snapshot: string; blockedReason?: string }> {
    const settleMs = this.options.paneShellSettleMs ?? 200;
    if (settleMs > 0) {
      await new Promise(resolve => setTimeout(resolve, settleMs));
    }
    let preLaunchText = '';
    try {
      const pre = await client.paneRead({
        pane_id: paneId,
        source: 'recent_unwrapped',
        format: 'text',
        strip_ansi: true
      });
      preLaunchText = pre.text;
    } catch {
      preLaunchText = '';
    }
    const launchCmd = buildPaneShellLaunchCommand(this.agent, args);
    await client.paneSendInput(paneId, launchCmd, ['enter']);
    const snapshot = await this.waitForPaneShellStartup(client, paneId, preLaunchText, launchCmd);
    return {
      snapshot,
      blockedReason: detectPaneShellBlockedReason(snapshot)
    };
  }

  private async waitUntilUnblocked(turn: ActiveTurnContext): Promise<void> {
    if (!this.client) return;
    while (this.activeTurn === turn && !turn.interrupted && !this.stopped) {
      // Give CLI a short grace window after sending an unblock key so its modal can dismiss cleanly
      const sinceKeys = Date.now() - this.lastKeysSentAtMs;
      if (this.lastKeysSentAtMs > 0 && sinceKeys < 350) {
        await new Promise(resolve => setTimeout(resolve, 350 - sinceKeys));
      }
      if (this.activeTurn !== turn || turn.interrupted || this.stopped) return;
      let paneText = '';
      try {
        paneText = await this.readPaneScreenForBlocked();
      } catch {
        paneText = '';
      }
      const detectedReason = detectPaneShellBlockedReason(paneText);
      const paneReason = detectedReason && !this.isDismissedBlockedScreen(paneText) ? detectedReason : undefined;
      if (paneReason) {
        this.handleAgentStatusUpdate('blocked', {
          terminal_id: this.meta.paneId ?? '',
          pane_id: this.meta.paneId ?? '',
          workspace_id: this.meta.workspaceId ?? '',
          tab_id: this.meta.tabId ?? '',
          focused: false,
          revision: 0,
          agent_status: 'blocked',
          state_labels: { blocked: paneReason }
        }, paneText);
      } else if (this.isPaneShellMode()) {
        if (this.meta.blocked) {
          this.activeBlockedPermissionId = undefined;
          this.lastBlockedPreview = undefined;
          this.emitMeta({ blocked: false, blockedReason: undefined });
        }
        return;
      } else {
        let status: HerdrAgentStatus | undefined;
        let info: HerdrAgentInfo | undefined;
        try {
          info = await this.client.agentGet(this.targetName());
          status = info.agent_status;
        } catch {
          status = this.meta.blocked ? 'blocked' : 'idle';
        }
        if (status !== 'blocked' && (!info?.launch_pending || info.interactive_ready)) {
          if (this.meta.blocked) {
            this.activeBlockedPermissionId = undefined;
            this.lastBlockedPreview = undefined;
            this.emitMeta({ blocked: false, blockedReason: undefined });
          }
          return;
        }
        if (status === 'blocked') {
          const snapshot = this.activeBlockedPermissionId ? undefined : await this.readCurrentPaneTextWithTimeout(350);
          this.handleAgentStatusUpdate('blocked', info, snapshot);
        }
      }
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          this.unblockWaiters.delete(wake);
          resolve();
        }, 350);
        const wake = () => {
          clearTimeout(timer);
          this.unblockWaiters.delete(wake);
          resolve();
        };
        this.unblockWaiters.add(wake);
      });
    }
  }

  async start(): Promise<void> {
    if (this.started && !this.stopped) return;
    this.stopped = false;
    this.startedAtMs = Date.now();

    const socketPath = resolveHerdrSocketPath({
      socketPath: this.options.settings.socketPath,
      sessionName: this.options.settings.sessionName
    });

    this.client = this.options.client ?? await ensureHerdrServer({
      binaryPath: this.options.settings.binaryPath,
      socketPath: this.options.settings.socketPath,
      sessionName: this.options.settings.sessionName,
      autoStartServer: this.options.settings.autoStartServer
    });

    // Try re-attaching to an existing live Herdr pane (e.g. after an AgentDock daemon restart)
    let attachedAgent: HerdrAgentInfo | undefined;
    let attachedShellPane = false;
    if (this.meta.paneId || this.meta.agentName) {
      if (this.isPaneShellMode() && this.meta.paneId) {
        try {
          const pane = await this.client.paneGet(this.meta.paneId);
          attachedShellPane = true;
          this.emitMeta({
            paneId: pane.pane_id,
            workspaceId: pane.workspace_id,
            tabId: pane.tab_id,
            launchMode: 'pane-shell',
            socketPath
          });
        } catch {
          attachedShellPane = false;
        }
      } else {
        try {
          attachedAgent = await this.client.agentGet(this.meta.agentName ?? this.meta.paneId!);
        } catch {
          attachedAgent = undefined;
        }
      }
    }

    let startupBlockedAgent: HerdrAgentInfo | undefined;
    let startupBlockedReason: string | undefined;
    let startupBlockedSnapshot: string | undefined;
    if (attachedAgent) {
      this.emitMeta({
        paneId: attachedAgent.pane_id,
        workspaceId: attachedAgent.workspace_id,
        tabId: attachedAgent.tab_id,
        agentName: attachedAgent.name ?? this.meta.agentName,
        agentKind: attachedAgent.agent ?? this.meta.agentKind,
        launchMode: 'herdr-native',
        nativeSessionId: attachedAgent.agent_session?.value ?? this.meta.nativeSessionId,
        socketPath,
        blocked: attachedAgent.agent_status === 'blocked'
      });
      if (attachedAgent.agent_status === 'blocked') startupBlockedAgent = attachedAgent;
    } else if (!attachedShellPane) {
      const herdrKind = resolveHerdrAgentKind(this.agent);
      const safeSuffix = this.options.sessionId.replace(/^ses_/i, '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 12) || randomUUID().slice(0, 8);
      const agentName = `ad-${safeSuffix}`;
      if (
        !this.options.resumeSessionId
        && !this.meta.nativeSessionId
        && !this.meta.transcriptPath
        && this.sidecarAdapter?.snapshotExistingFiles
        && this.options.settings.enableTranscriptSidecar !== false
      ) {
        try {
          const existing = await this.sidecarAdapter.snapshotExistingFiles({
            agentId: this.agent.id,
            agentKind: herdrKind,
            cwd: this.agent.cwd ?? process.cwd(),
            startedAtMs: this.startedAtMs,
            homeDir: this.options.homeDir
          });
          this.excludedSidecarFiles = new Set(existing);
        } catch {
          this.excludedSidecarFiles = undefined;
        }
      }
      const created = await this.client.workspaceCreate({
        cwd: this.agent.cwd ?? process.cwd(),
        label: `agentdock:${this.agent.id}:${this.options.sessionId.slice(0, 8)}`,
        focus: false,
        env: this.buildLaunchEnv()
      });
      let systemPromptFile: string | undefined;
      const def = lookupHerdrCliDefinition(this.agent.id);
      const trimmedSystemPrompt = this.agent.systemPrompt?.trim();
      if (def?.systemPromptChannel === 'cli-flag' && trimmedSystemPrompt && !isShellSafeInlineArg(trimmedSystemPrompt)) {
        const spDir = join(tmpdir(), 'agentdock-herdr-sp');
        mkdirSync(spDir, { recursive: true });
        systemPromptFile = join(spDir, `${safeSuffix}-${randomUUID().slice(0, 6)}.txt`);
        writeFileSync(systemPromptFile, trimmedSystemPrompt, 'utf8');
        this.systemPromptFilePath = systemPromptFile;
      }
      const effectiveResumeSessionId = this.options.resumeSessionId
        ?? this.meta.nativeSessionId
        ?? (this.meta.transcriptPath && this.sidecarAdapter
          ? extractNativeSessionIdFromTranscriptPath(this.sidecarAdapter.id, this.meta.transcriptPath)
          : undefined);
      const args = buildHerdrAgentArgs(this.agent, {
        resumeSessionId: effectiveResumeSessionId,
        systemPromptFile
      });

      const launchAsPaneShell = async () => {
        const launched = await this.launchPaneShellCli(this.client!, created.root_pane.pane_id, args);
        startupBlockedReason = launched.blockedReason;
        startupBlockedSnapshot = launched.snapshot;
        this.emitMeta({
          paneId: created.root_pane.pane_id,
          workspaceId: created.workspace.workspace_id,
          tabId: created.tab.tab_id,
          agentName,
          agentKind: herdrKind,
          launchMode: 'pane-shell',
          nativeSessionId: this.options.resumeSessionId ?? this.meta.nativeSessionId,
          socketPath,
          blocked: Boolean(launched.blockedReason),
          ...(launched.blockedReason ? { blockedReason: launched.blockedReason } : {})
        });
      };

      if (this.isPaneShellMode()) {
        try {
          await launchAsPaneShell();
        } catch (error) {
          await this.client.workspaceClose(created.workspace.workspace_id).catch(() => undefined);
          throw error;
        }
      } else {
        let started: { agent: HerdrAgentInfo; argv: string[] } | undefined;
        let fellBackToPaneShell = false;
        try {
          started = await this.startAgentInPaneWithShellRetry(this.client, {
            name: agentName,
            kind: herdrKind,
            pane_id: created.root_pane.pane_id,
            args,
            timeout_ms: 30_000
          });
        } catch (error) {
          const startupBlocked = error instanceof HerdrRpcError
            && error.code === 'agent_not_ready'
            && /blocked/i.test(error.message);
          if (startupBlocked) {
            try {
              const blockedInfo = await this.client.agentGet(created.root_pane.pane_id);
              started = { agent: blockedInfo, argv: [] };
            } catch {
              await this.client.workspaceClose(created.workspace.workspace_id).catch(() => undefined);
              throw error;
            }
          } else if (isUnsupportedHerdrKindError(error)) {
            // Transparent fallback to shell-pane mode when Herdr rejects a non-built-in kind
            try {
              await launchAsPaneShell();
              fellBackToPaneShell = true;
            } catch (shellErr) {
              await this.client.workspaceClose(created.workspace.workspace_id).catch(() => undefined);
              throw shellErr;
            }
          } else {
            await this.client.workspaceClose(created.workspace.workspace_id).catch(() => undefined);
            throw error;
          }
        }
        if (!fellBackToPaneShell && started) {
          const readyAgent = await this.waitForAgentInteractiveReady(this.client, started.agent);
          if (readyAgent.agent_status === 'blocked') startupBlockedAgent = readyAgent;
          this.emitMeta({
            paneId: readyAgent.pane_id,
            workspaceId: readyAgent.workspace_id,
            tabId: readyAgent.tab_id,
            agentName: readyAgent.name ?? agentName,
            agentKind: readyAgent.agent ?? herdrKind,
            launchMode: 'herdr-native',
            nativeSessionId: readyAgent.agent_session?.value ?? this.options.resumeSessionId ?? this.meta.nativeSessionId,
            socketPath,
            blocked: readyAgent.agent_status === 'blocked'
          });
        }
      }
    }

    if (attachedAgent || attachedShellPane || this.options.resumeSessionId || this.meta.nativeSessionId || this.meta.transcriptPath) {
      await this.tryAttachSidecar(true);
    }

    if (this.meta.paneId) {
      this.subscription = await this.client.subscribe(
        [
          { type: 'pane.agent_status_changed', pane_id: this.meta.paneId },
          { type: 'pane.agent_detected' },
          { type: 'pane.exited' },
          { type: 'pane.closed' }
        ],
        {
          onEvent: event => this.handleHerdrEvent(event),
          onReconcile: snapshot => {
            if (this.isPaneShellMode()) return;
            const pane = snapshot.agents?.find(a => a.pane_id === this.meta.paneId);
            if (pane) this.handleAgentStatusUpdate(pane.agent_status, pane);
          },
          onError: () => {
            // Transient reconnect noise does not fail an active turn unless reconnect exhausts
          }
        }
      );
    }

    if (startupBlockedAgent) {
      const snapshot = await this.readCurrentPaneTextWithTimeout(350);
      this.handleAgentStatusUpdate('blocked', startupBlockedAgent, snapshot);
    } else if (startupBlockedReason) {
      this.handleAgentStatusUpdate('blocked', {
        terminal_id: this.meta.paneId ?? '',
        pane_id: this.meta.paneId ?? '',
        workspace_id: this.meta.workspaceId ?? '',
        tab_id: this.meta.tabId ?? '',
        focused: false,
        revision: 0,
        agent_status: 'blocked',
        state_labels: { blocked: startupBlockedReason }
      }, startupBlockedSnapshot);
    }

    this.started = true;
  }

  private async tryAttachSidecar(seekToEndIfExisting: boolean): Promise<void> {
    if (!this.sidecarAdapter || this.options.settings.enableTranscriptSidecar === false) return;
    if (this.sidecarTailer) return;

    const filePath = await this.sidecarAdapter.discoverFile({
      agentId: this.agent.id,
      agentKind: this.meta.agentKind ?? this.agent.id,
      cwd: this.agent.cwd ?? process.cwd(),
      nativeSessionId: this.meta.nativeSessionId,
      transcriptPath: this.meta.transcriptPath,
      startedAtMs: this.startedAtMs,
      homeDir: this.options.homeDir,
      excludeFiles: this.excludedSidecarFiles
    });
    if (!filePath) return;

    this.sidecarTailer = new TranscriptFileTailer(filePath, this.sidecarAdapter, {
      startAtEnd: seekToEndIfExisting
    });
    if (seekToEndIfExisting) {
      await this.sidecarTailer.seekToEnd();
    }
    const derivedNativeSessionId = !this.meta.nativeSessionId
      ? extractNativeSessionIdFromTranscriptPath(this.sidecarAdapter.id, filePath)
      : undefined;
    this.emitMeta({
      transcriptSource: this.sidecarAdapter.id,
      transcriptPath: filePath,
      ...(derivedNativeSessionId ? { nativeSessionId: derivedNativeSessionId } : {})
    });
  }

  private async drainSidecarSilently(attachAtEndIfMissing = false): Promise<void> {
    const next = this.sidecarChain.then(async () => {
      if (!this.sidecarAdapter || this.options.settings.enableTranscriptSidecar === false) return;
      if (!this.sidecarTailer && attachAtEndIfMissing) {
        if (this.client && !this.meta.nativeSessionId && !this.isPaneShellMode()) {
          try {
            const info = await this.client.agentGet(this.targetName());
            if (info.agent_session?.value) {
              this.emitMeta({ nativeSessionId: info.agent_session.value });
            }
          } catch {
            // ignore
          }
        }
        await this.tryAttachSidecar(true);
      }
      if (!this.sidecarTailer) return;
      await this.sidecarTailer.drainSilently();
    });
    this.sidecarChain = next.catch(() => undefined);
    await next;
  }

  private async pollSidecar(targetTurn?: ActiveTurnContext): Promise<number> {
    let emittedCount = 0;
    const next = this.sidecarChain.then(async () => {
      emittedCount = await this.pollSidecarSerialized(targetTurn);
    });
    this.sidecarChain = next.catch(() => undefined);
    await next;
    return emittedCount;
  }

  private async pollSidecarSerialized(targetTurn?: ActiveTurnContext): Promise<number> {
    if (!this.sidecarAdapter || this.options.settings.enableTranscriptSidecar === false) return 0;
    const turnRef = targetTurn ?? this.activeTurn;
    if (!turnRef) {
      if (this.sidecarTailer) {
        await this.sidecarTailer.drainSilently();
      }
      return 0;
    }
    if (!this.sidecarTailer) {
      // Refresh nativeSessionId from Herdr if hook just reported it
      if (this.client && !this.meta.nativeSessionId && !this.isPaneShellMode()) {
        try {
          const info = await this.client.agentGet(this.targetName());
          if (info.agent_session?.value) {
            this.emitMeta({ nativeSessionId: info.agent_session.value });
          }
        } catch {
          // ignore
        }
      }
      await this.tryAttachSidecar(false);
    }
    if (!this.sidecarTailer) return 0;

    const entries = await this.sidecarTailer.pollEntries();
    let emittedCount = 0;
    for (const evt of entries) {
      if (evt.type === 'user_turn') {
        if (userTurnMatchesPrompt(evt.data.text, turnRef.rawPrompt, turnRef.prompt)) {
          turnRef.sidecarTurnGate = 'matched';
          turnRef.sidecarMatchedOwnPrompt = true;
          turnRef.lastActivityAtMs = Date.now();
        } else {
          turnRef.sidecarTurnGate = 'foreign_turn';
        }
        continue;
      }
      if (evt.type === 'session_title') {
        this.options.onEvent(evt);
        continue;
      }
      if (turnRef.sidecarTurnGate === 'awaiting_prompt' || turnRef.sidecarTurnGate === 'foreign_turn') {
        turnRef.droppedStaleSidecarEvents += 1;
        continue;
      }
      turnRef.sidecarEmittedAssistantActivity = true;
      if (evt.type === 'text' && typeof evt.data?.text === 'string' && evt.data.text.trim()) {
        turnRef.sidecarEmittedText = true;
        turnRef.sidecarEmittedTextAfterLastTool = true;
      } else if (evt.type === 'tool_call' && typeof evt.data?.id === 'string' && evt.data.status !== 'completed' && evt.data.status !== 'failed') {
        turnRef.sidecarSawToolActivity = true;
        turnRef.sidecarEmittedTextAfterLastTool = false;
        turnRef.openSidecarToolIds.add(evt.data.id);
      } else if (evt.type === 'tool_result' && typeof evt.data?.id === 'string') {
        turnRef.sidecarSawToolActivity = true;
        turnRef.sidecarEmittedTextAfterLastTool = false;
        turnRef.openSidecarToolIds.delete(evt.data.id);
      }
      this.options.onEvent(evt);
      emittedCount += 1;
    }
    return emittedCount;
  }

  private handleHerdrEvent(envelope: HerdrEventEnvelope): void {
    const data = envelope.data ?? {};
    if (envelope.event === 'pane.agent_status_changed' || envelope.event === 'pane_agent_status_changed') {
      const payload = data as unknown as HerdrPaneAgentStatusChangedData;
      if (this.meta.paneId && payload.pane_id && payload.pane_id !== this.meta.paneId) return;
      if (payload.agent_status === 'blocked' && !this.activeBlockedPermissionId && this.client && !this.stopped) {
        if (this.blockedInspectInFlight) return;
        this.blockedInspectInFlight = true;
        void Promise.all([
          this.client.agentGet(this.targetName()).catch(() => undefined),
          this.readCurrentPaneTextWithTimeout(250)
        ])
          .then(([info, snapshot]) => {
            if (this.stopped) return;
            if (info && info.agent_status !== 'blocked') {
              this.handleAgentStatusUpdate(info.agent_status, info);
              return;
            }
            this.handleAgentStatusUpdate('blocked', info, snapshot);
          })
          .finally(() => { this.blockedInspectInFlight = false; });
        return;
      }
      this.handleAgentStatusUpdate(payload.agent_status);
      return;
    }
    if (
      envelope.event === 'pane.exited'
      || envelope.event === 'pane_exited'
      || envelope.event === 'pane.closed'
      || envelope.event === 'pane_closed'
    ) {
      const payload = data as unknown as HerdrPaneExitedData | HerdrPaneClosedData;
      if (this.meta.paneId && payload.pane_id && payload.pane_id !== this.meta.paneId) return;
      if (this.activeTurn) {
        const turn = this.activeTurn;
        this.clearTurnTimers(turn);
        this.activeTurn = undefined;
        turn.reject(new Error(`Herdr pane ${this.meta.paneId} exited before turn completed`));
      }
      if (!this.stopped) {
        this.options.onExit?.(1);
      }
    }
  }

  private clearIdleConfirmTimer(turn?: ActiveTurnContext): void {
    if (turn?.idleConfirmTimer) {
      clearTimeout(turn.idleConfirmTimer);
      turn.idleConfirmTimer = undefined;
    }
  }

  private isSidecarBlockedByForeignOrStaleTurn(turn: ActiveTurnContext): boolean {
    if (turn.sidecarMatchedOwnPrompt) return false;
    if (turn.sidecarTurnGate === 'foreign_turn') return true;
    if (turn.sidecarTurnGate === 'awaiting_prompt' && turn.droppedStaleSidecarEvents > 0) return true;
    return false;
  }

  private scheduleIdleFinishConfirm(turn: ActiveTurnContext): void {
    if (this.activeTurn !== turn || turn.idleConfirmTimer) return;
    const confirmDelayMs = Math.min(1_800, Math.max(120, this.pollIntervalMs * 5));
    turn.idleConfirmTimer = setTimeout(() => {
      turn.idleConfirmTimer = undefined;
      if (this.activeTurn !== turn || !this.client) return;
      void (async () => {
        try {
          const newlyEmitted = await this.pollSidecar(turn);
          if (newlyEmitted > 0) {
            turn.lastActivityAtMs = Date.now();
            turn.sawWorking = true;
          }
          const [info, read, paneScreen] = await Promise.all([
            this.client!.agentGet(this.targetName()),
            this.client!.agentRead({
              target: this.targetName(),
              source: 'recent_unwrapped',
              format: 'text',
              strip_ansi: true
            }).catch(() => undefined),
            this.readPaneScreenForBlocked()
          ]);
          if (this.activeTurn !== turn) return;
          const blockedByForeignOrStaleTurn = this.isSidecarBlockedByForeignOrStaleTurn(turn);
          if (read?.text) {
            const delta = diffTerminalSnapshot(turn.lastPolledSnapshot, read.text);
            turn.lastPolledSnapshot = read.text;
            if (delta && !blockedByForeignOrStaleTurn) {
              turn.lastActivityAtMs = Date.now();
              this.emitCleanedRawTerminal(turn, delta);
            }
          }
          if (paneScreen) {
            const paneDelta = diffTerminalSnapshot(turn.lastPolledPaneScreen, paneScreen);
            turn.lastPolledPaneScreen = paneScreen;
            if (paneDelta && !blockedByForeignOrStaleTurn) {
              turn.lastActivityAtMs = Date.now();
            }
          }
          if (info.agent_status === 'working' || info.agent_status === 'blocked') {
            this.handleAgentStatusUpdate(info.agent_status, info);
            return;
          }
          // Never complete this turn on stale/foreign turn quiescence (e.g. a manual terminal
          // prompt like `hi>` finishing just before our submitted prompt starts executing).
          if (blockedByForeignOrStaleTurn) {
            turn.lastBusyAtMs = Date.now();
            if (info.completion_seq !== undefined) turn.initialCompletionSeq = info.completion_seq;
            this.scheduleIdleFinishConfirm(turn);
            return;
          }
          // If the transcript records user_turn rows and our own user_turn hasn't appeared yet,
          // wait during a flush grace window before treating idle/done as completion.
          if (
            turn.sidecarTurnGate === 'awaiting_prompt'
            && Date.now() - turn.promptSubmittedAtMs < Math.min(2_500, Math.max(250, this.pollIntervalMs * 8))
          ) {
            this.scheduleIdleFinishConfirm(turn);
            return;
          }
          const spinnerVisible = isActiveSpinnerVisible(turn.lastPolledSnapshot) || isActiveSpinnerVisible(paneScreen);
          // If an active spinner is still drawn or a sidecar tool call is still awaiting its result,
          // this was a transient TUI redraw flicker rather than a real turn completion.
          // Only update `lastBusyAtMs` (never `lastActivityAtMs`) so a frozen spinner or stalled tool
          // call cannot defeat the idle-timeout watchdog.
          if (
            info.agent_status !== 'done'
            && (turn.openSidecarToolIds.size > 0 || spinnerVisible)
          ) {
            turn.lastBusyAtMs = Date.now();
            this.scheduleIdleFinishConfirm(turn);
            return;
          }
          // For CLIs without a native `done` hook (status stays `idle`, e.g. OMP), do not cut off
          // the turn immediately after a tool_result while the LLM is preparing the next step, or
          // after matching our user_turn before any assistant output has been produced.
          if (info.agent_status !== 'done' && this.sidecarTailer) {
            const awaitingFirstAssistantAfterPrompt = turn.sidecarTurnGate === 'matched' && !turn.sidecarEmittedAssistantActivity;
            const lastObservedMs = Math.max(turn.lastActivityAtMs, turn.lastBusyAtMs ?? 0);
            const awaitingPostToolReply = turn.sidecarSawToolActivity
              && !turn.sidecarEmittedTextAfterLastTool
              && Date.now() - lastObservedMs < Math.min(12_000, Math.max(1_200, this.pollIntervalMs * 20));
            if (awaitingFirstAssistantAfterPrompt || awaitingPostToolReply) {
              this.scheduleIdleFinishConfirm(turn);
              return;
            }
          }
          if (info.agent_status === 'done' || info.agent_status === 'idle') {
            void this.finishActiveTurn(turn);
          }
        } catch {
          if (this.activeTurn === turn) void this.finishActiveTurn(turn);
        }
      })();
    }, confirmDelayMs);
    turn.idleConfirmTimer.unref?.();
  }

  private clearPaneShellBlockedWatcher(): void {
    if (this.paneShellBlockedTimer) {
      clearInterval(this.paneShellBlockedTimer);
      this.paneShellBlockedTimer = undefined;
    }
  }

  private ensurePaneShellBlockedWatcher(): void {
    if (this.paneShellBlockedTimer || this.stopped || !this.meta.paneId) return;
    let checking = false;
    this.paneShellBlockedTimer = setInterval(() => {
      if (checking || this.stopped || !this.meta.blocked || !this.client || this.activeTurn) {
        if (this.stopped || !this.meta.blocked) this.clearPaneShellBlockedWatcher();
        return;
      }
      checking = true;
      void this.readPaneScreenForBlocked()
        .then(text => {
          if (this.stopped || !this.meta.blocked) {
            this.clearPaneShellBlockedWatcher();
            return;
          }
          if (!detectPaneShellBlockedReason(text)) {
            this.clearPaneShellBlockedWatcher();
            this.activeBlockedPermissionId = undefined;
            this.lastBlockedPreview = undefined;
            this.emitMeta({ blocked: false, blockedReason: undefined });
            this.notifyUnblockWaiters();
          }
        })
        .catch(() => undefined)
        .finally(() => { checking = false; });
    }, this.pollIntervalMs);
    this.paneShellBlockedTimer.unref?.();
  }

  private handleAgentStatusUpdate(status: HerdrAgentStatus, info?: HerdrAgentInfo, snapshot?: string): void {
    if (info?.agent_session?.value && info.agent_session.value !== this.meta.nativeSessionId) {
      this.emitMeta({ nativeSessionId: info.agent_session.value });
    }
    if (status === 'working') {
      this.clearIdleConfirmTimer(this.activeTurn);
      if (this.activeTurn?.promptSubmitted) this.activeTurn.sawWorking = true;
      if (this.meta.blocked) {
        this.activeBlockedPermissionId = undefined;
        this.lastBlockedPreview = undefined;
        this.emitMeta({ blocked: false, blockedReason: undefined });
      }
      this.notifyUnblockWaiters();
      return;
    }
    if (status === 'blocked') {
      this.clearIdleConfirmTimer(this.activeTurn);
      // 用户刚在卡片里解决过这个阻塞，但终端还没重绘完：同一画面不要立刻再弹一张卡。
      if (snapshot && this.isDismissedBlockedScreen(snapshot)) return;
      // Avoid emitting a duplicate permission card right after user just clicked an unblock key
      if (!this.activeBlockedPermissionId && this.lastKeysSentAtMs > 0 && Date.now() - this.lastKeysSentAtMs < 1_500) {
        return;
      }
      const reason = info?.state_labels?.blocked ?? 'Waiting for interactive terminal confirmation';
      const wasBlocked = Boolean(this.meta.blocked);
      this.emitMeta({ blocked: true, blockedReason: reason });
      if (this.meta.paneId) this.ensurePaneShellBlockedWatcher();
      if (!this.activeBlockedPermissionId) {
        const permId = `herdr_blocked_${randomUUID().slice(0, 8)}`;
        this.activeBlockedPermissionId = permId;
        const syncPreview = extractBlockedPanePreview(snapshot ?? this.activeTurn?.lastPolledSnapshot);
        if (syncPreview) this.lastBlockedPreview = syncPreview;
        const initialSummary = summarizeHerderBlockedPrompt({
          title: reason,
          preview: syncPreview,
          cwd: this.agent.cwd
        });
        const needsAsyncPreview = !syncPreview && snapshot === undefined && Boolean(this.client && this.meta.paneId);
        const basePayload = {
          id: permId,
          title: reason,
          status: 'pending',
          source: 'herder_blocked',
          paneId: this.meta.paneId,
          blockedKind: initialSummary.kind,
          blockedTier: initialSummary.tier,
          previewReady: true,
          options: [
            { id: 'approve', label: 'Approve', kind: 'allow_once' },
            { id: 'reject', label: 'Cancel', kind: 'reject_once' }
          ]
        };
        this.options.onEvent({
          type: 'permission_request',
          data: syncPreview ? { ...basePayload, preview: syncPreview } : basePayload
        });
        if (needsAsyncPreview) {
          // 启动弹窗只存在于真实终端画面里；`agent.read` 是 Agent 视角增量，通常看不到它。
          // 这里必须优先读 pane，否则卡片会退化成「unknown / terminal」并只剩裸终端提示。
          void (async () => {
            const paneText = (await this.readPaneScreenForBlocked()) || (await this.readCurrentPaneTextWithTimeout(400));
            return paneText;
          })()
            .then(text => {
              if (this.activeBlockedPermissionId !== permId || !this.meta.blocked) return;
              const preview = extractBlockedPanePreview(text);
              if (!preview) return;
              this.lastBlockedPreview = preview;
              const refined = summarizeHerderBlockedPrompt({
                title: reason,
                preview,
                cwd: this.agent.cwd
              });
              this.options.onEvent({
                type: 'permission_request',
                data: {
                  ...basePayload,
                  preview,
                  blockedKind: refined.kind,
                  blockedTier: refined.tier,
                  previewReady: true
                }
              });
            })
            .catch(() => undefined);
        }
      } else if (wasBlocked && this.activeTurn && !this.activeTurn.promptSubmitted && !this.activeTurn.syncedBlockedMeta) {
        // Re-sync blocked metadata once per turn after runTask switched session state to 'thinking'
        this.activeTurn.syncedBlockedMeta = true;
        this.options.onEvent({ type: 'engine_meta', data: { ...this.meta, blocked: true, blockedReason: reason } });
      }
      return;
    }
    if (status === 'done' || status === 'idle') {
      if (this.meta.blocked) {
        this.activeBlockedPermissionId = undefined;
        this.lastBlockedPreview = undefined;
        this.emitMeta({ blocked: false, blockedReason: undefined });
      }
      this.notifyUnblockWaiters();
      const turn = this.activeTurn;
      if (turn?.promptSubmitted) {
        if (this.isSidecarBlockedByForeignOrStaleTurn(turn)) {
          if (info?.completion_seq !== undefined) turn.initialCompletionSeq = info.completion_seq;
          return;
        }
        const completionAdvanced = info?.completion_seq !== undefined
          && turn.initialCompletionSeq !== undefined
          && info.completion_seq > turn.initialCompletionSeq;
        if (status === 'done' && (turn.sawWorking || completionAdvanced || turn.initialCompletionSeq === undefined)) {
          if (turn.sidecarTurnGate === 'awaiting_prompt') {
            this.scheduleIdleFinishConfirm(turn);
          } else {
            this.clearIdleConfirmTimer(turn);
            void this.finishActiveTurn(turn);
          }
        } else if (status === 'idle' && (turn.sawWorking || completionAdvanced)) {
          // Real TUIs (Codex / Agy) can briefly flicker `working -> idle` mid-turn during redraws or tool calls.
          // Confirm quiescence instead of cutting off the turn early!
          this.scheduleIdleFinishConfirm(turn);
        }
      }
    }
  }

  private isDismissedBlockedScreen(snapshot?: string): boolean {
    if (!this.dismissedBlockedScreen) return false;
    if (blockedScreenSignature(snapshot) === this.dismissedBlockedScreen) return true;
    this.dismissedBlockedScreen = undefined;
    return false;
  }

  /**
   * 用户拒绝启动弹窗后 CLI 直接退出（信任/Bypass 里选 No, exit，登录里 Esc）。
   * 这是明确的用户取消，不是运行故障：先发 cancelled，让 Runtime 收成「已中断」而不是错误。
   */
  private cliExitAfterRejectionError(): Error {
    this.options.onEvent({ type: 'completed', data: { stopReason: 'cancelled' } });
    return new Error('CLI exited after the interactive prompt was cancelled');
  }

  private shouldEmitRawTerminal(): boolean {
    if (this.sidecarTailer) return false;
    if (this.sidecarAdapter && this.options.settings.enableTranscriptSidecar !== false) return false;
    return true;
  }

  private emitCleanedRawTerminal(turn: ActiveTurnContext, rawDelta: string): void {
    if (!this.shouldEmitRawTerminal()) return;
    const cleaned = sanitizePtyPreviewDelta(rawDelta);
    if (!cleaned || cleaned === turn.lastEmittedTerminalDelta) return;
    turn.lastEmittedTerminalDelta = cleaned;
    this.options.onEvent({
      type: 'raw_terminal',
      data: { text: cleaned, source: 'herder', display: 'terminal', paneId: this.meta.paneId },
      raw: cleaned
    });
  }

  private clearTurnTimers(turn: ActiveTurnContext): void {
    if (turn.pollTimer) {
      clearInterval(turn.pollTimer);
      turn.pollTimer = undefined;
    }
    this.clearIdleConfirmTimer(turn);
    if (turn.timeoutTimer) {
      clearInterval(turn.timeoutTimer);
      turn.timeoutTimer = undefined;
    }
  }

  private async finishActiveTurn(turn: ActiveTurnContext): Promise<void> {
    if (this.activeTurn !== turn) return;
    this.activeTurn = undefined;
    this.clearTurnTimers(turn);

    if (turn.interrupted) {
      this.clearPaneShellBlockedWatcher();
      if (this.meta.blocked || this.activeBlockedPermissionId) {
        this.activeBlockedPermissionId = undefined;
        this.lastBlockedPreview = undefined;
        this.emitMeta({ blocked: false, blockedReason: undefined });
      }
      this.options.onEvent({ type: 'completed', data: { stopReason: 'cancelled' } });
      turn.resolve();
      return;
    }

    try {
      // Final drain of JSONL transcript sidecar (pass `turn` explicitly since `this.activeTurn` is already detached).
      // Real CLIs (Claude / Codex / Agy / Cursor) may flush the final JSONL row a few hundred ms after going idle.
      await this.pollSidecar(turn);
      if (this.sidecarAdapter && !turn.sidecarEmittedText && this.options.settings.enableTranscriptSidecar !== false) {
        for (let attempt = 0; attempt < 8 && !turn.sidecarEmittedText && !this.stopped; attempt++) {
          await new Promise(resolve => setTimeout(resolve, 150));
          await this.pollSidecar(turn);
        }
      }

      // Always fetch final recent_unwrapped snapshot
      let finalSnapshot = turn.lastPolledSnapshot;
      if (this.client) {
        try {
          finalSnapshot = await this.readCurrentPaneText();
          const tailDelta = diffTerminalSnapshot(turn.lastPolledSnapshot, finalSnapshot);
          if (tailDelta) {
            this.emitCleanedRawTerminal(turn, tailDelta);
          }
        } catch {
          // Use last polled snapshot if final read failed
        }
      }

      // CRITICAL: Guarantee a normalized `type: 'text'` event at turn completion so
      // `resolveTaskOutcome()`, kitten supervision, Lark sync, and pure XML output plugins work 100%.
      if (!turn.sidecarEmittedText && !this.isSidecarBlockedByForeignOrStaleTurn(turn)) {
        const finalText = extractFinalPtyAnswer(turn.baselineSnapshot, finalSnapshot, turn.prompt);
        if (finalText) {
          this.options.onEvent({
            type: 'text',
            data: { text: finalText, source: 'herder-pty' }
          });
        }
      }

      this.options.onEvent({ type: 'completed', data: { stopReason: 'end_turn' } });
      turn.resolve();
    } catch (error) {
      turn.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  async send(prompt: string): Promise<void> {
    if (!this.started) await this.start();
    if (!this.client) throw new Error('Herdr client is not connected');

    // After a mid-turn Stop/interrupt, CLIs like Claude Code restore the interrupted prompt
    // into their TUI input box; wait for idle and clear the input line so the next prompt is never concatenated (BUG-23).
    if (this.needsInputLineClear) {
      this.needsInputLineClear = false;
      await this.waitUntilNotWorking(3_000);
      await this.clearTuiInputLine();
    }

    let effectivePrompt = prompt;
    const def = lookupHerdrCliDefinition(this.agent.id);
    if (
      !this.firstTurnSent
      && this.agent.systemPrompt?.trim()
      && (def?.systemPromptChannel ?? 'first-turn-prefix') === 'first-turn-prefix'
    ) {
      effectivePrompt = `${this.agent.systemPrompt.trim()}\n\n${prompt}`;
    }
    this.firstTurnSent = true;

    let baselineSnapshot = '';
    let initialCompletionSeq: number | undefined;
    if (!this.isPaneShellMode()) {
      try {
        const info = await this.client.agentGet(this.targetName());
        // Agent 还活着才说明上一轮的「拒绝后退出」已经结束；否则保留标记，让本轮收成取消。
        this.rejectedBlockedPrompt = false;
        initialCompletionSeq = info.completion_seq;
        if (info.agent_session?.value && info.agent_session.value !== this.meta.nativeSessionId) {
          this.emitMeta({ nativeSessionId: info.agent_session.value });
        }
      } catch {
        // best effort
      }
    }
    try {
      baselineSnapshot = await this.readCurrentPaneText();
    } catch {
      baselineSnapshot = '';
    }
    const baselinePaneScreen = this.isPaneShellMode()
      ? baselineSnapshot
      : await this.readPaneScreenForBlocked();

    // Silently advance sidecar cursor past any pre-existing/stale lines (never emit them into the new turn!)
    await this.drainSidecarSilently(true);

    await new Promise<void>((resolve, reject) => {
      const turn: ActiveTurnContext = {
        rawPrompt: prompt,
        prompt: effectivePrompt,
        baselineSnapshot,
        lastPolledSnapshot: baselineSnapshot,
        lastPolledPaneScreen: baselinePaneScreen,
        lastEmittedTerminalDelta: '',
        lastActivityAtMs: Date.now(),
        promptSubmitted: false,
        promptSubmittedAtMs: 0,
        sawWorking: false,
        initialCompletionSeq,
        sidecarTurnGate: this.sidecarTailer?.hasObservedUserTurns() ? 'awaiting_prompt' : 'open',
        sidecarMatchedOwnPrompt: false,
        droppedStaleSidecarEvents: 0,
        sidecarEmittedAssistantActivity: false,
        sidecarEmittedText: false,
        sidecarSawToolActivity: false,
        sidecarEmittedTextAfterLastTool: false,
        openSidecarToolIds: new Set<string>(),
        interrupted: false,
        resolve,
        reject
      };
      this.activeTurn = turn;

      const timeoutMs = this.options.turnTimeoutMs ?? Math.max(30_000, (this.agent.timeout ?? 600) * 1000);
      const toolCallIdleTimeoutMs = this.options.toolCallIdleTimeoutMs ?? Math.max(timeoutMs, TOOL_CALL_IDLE_TIMEOUT_MS);
      // 这里计的是“无活动”而不是整轮墙钟：持续的输出、工具调用和 sidecar 事件
      // 都会刷新 lastActivityAtMs。此前固定倒计时会把仍在产出进展的长任务误杀。
      const timeoutCheckMs = Math.max(250, Math.min(5_000, Math.floor(Math.min(timeoutMs, toolCallIdleTimeoutMs) / 4)));
      turn.timeoutTimer = setInterval(() => {
        if (this.activeTurn !== turn) return;
        const effectiveTimeoutMs = turn.openSidecarToolIds.size > 0
          ? toolCallIdleTimeoutMs
          : timeoutMs;
        if (Date.now() - turn.lastActivityAtMs < effectiveTimeoutMs) return;
        this.activeTurn = undefined;
        this.clearTurnTimers(turn);
        this.notifyUnblockWaiters();
        reject(new Error(
          `Herdr turn idle timed out: no output or tool activity for ${effectiveTimeoutMs}ms`
          + (turn.openSidecarToolIds.size > 0 ? ` (waiting on ${turn.openSidecarToolIds.size} tool call(s))` : '')
        ));
      }, timeoutCheckMs);
      turn.timeoutTimer.unref?.();

      let pollBusy = false;
      const runPoll = async () => {
        if (pollBusy || this.activeTurn !== turn || !this.client) return;
        pollBusy = true;
        try {
          if (this.isPaneShellMode()) {
            if (!turn.promptSubmitted) {
              if (this.meta.blocked) {
                const currentText = await this.readCurrentPaneText();
                if (!detectPaneShellBlockedReason(currentText)) {
                  this.clearPaneShellBlockedWatcher();
                  this.activeBlockedPermissionId = undefined;
                  this.lastBlockedPreview = undefined;
                  this.emitMeta({ blocked: false, blockedReason: undefined });
                  this.notifyUnblockWaiters();
                }
              }
              return;
            }
            const sidecarCount = await this.pollSidecar(turn);
            const currentText = await this.readCurrentPaneText();
            const blockedByForeignOrStaleTurn = this.isSidecarBlockedByForeignOrStaleTurn(turn);
            const delta = diffTerminalSnapshot(turn.lastPolledSnapshot, currentText);
            if (delta) {
              turn.lastPolledSnapshot = currentText;
              if (!blockedByForeignOrStaleTurn) {
                turn.lastActivityAtMs = Date.now();
                turn.sawWorking = true;
                this.emitCleanedRawTerminal(turn, delta);
              }
            } else if (currentText) {
              turn.lastPolledSnapshot = currentText;
            }
            if (sidecarCount > 0) {
              turn.lastActivityAtMs = Date.now();
              turn.sawWorking = true;
            }
            const detectedShellReason = detectPaneShellBlockedReason(currentText);
            const blockedReason = detectedShellReason && !this.isDismissedBlockedScreen(currentText)
              ? detectedShellReason
              : undefined;
            if (blockedReason) {
              this.handleAgentStatusUpdate('blocked', {
                terminal_id: this.meta.paneId ?? '',
                pane_id: this.meta.paneId ?? '',
                workspace_id: this.meta.workspaceId ?? '',
                tab_id: this.meta.tabId ?? '',
                focused: false,
                revision: 0,
                agent_status: 'blocked',
                state_labels: { blocked: blockedReason }
              }, currentText);
              return;
            }
            if (this.meta.blocked) {
              this.clearPaneShellBlockedWatcher();
              this.activeBlockedPermissionId = undefined;
              this.lastBlockedPreview = undefined;
              this.emitMeta({ blocked: false, blockedReason: undefined });
              this.notifyUnblockWaiters();
            }
            const busy = isActiveSpinnerVisible(currentText)
              || turn.openSidecarToolIds.size > 0
              || blockedByForeignOrStaleTurn;
            if (busy) {
              turn.lastBusyAtMs = Date.now();
              if (!blockedByForeignOrStaleTurn) turn.sawWorking = true;
              return;
            }
            if (turn.sawWorking || turn.sidecarEmittedText) {
              const quietMs = turn.sidecarEmittedText
                ? Math.min(800, Math.max(100, this.pollIntervalMs * 2))
                : Math.min(1_500, Math.max(150, this.pollIntervalMs * 4));
              const lastObservedMs = Math.max(turn.lastActivityAtMs, turn.lastBusyAtMs ?? 0);
              if (Date.now() - lastObservedMs >= quietMs) {
                void this.finishActiveTurn(turn);
              }
            }
            return;
          }

          let text = '';
          let blockedByForeignOrStaleTurn = false;
          if (turn.promptSubmitted) {
            const sidecarCount = await this.pollSidecar(turn);
            if (sidecarCount > 0) {
              turn.sawWorking = true;
              turn.lastActivityAtMs = Date.now();
            }
            blockedByForeignOrStaleTurn = this.isSidecarBlockedByForeignOrStaleTurn(turn);
            text = await this.readCurrentPaneText();
            const delta = diffTerminalSnapshot(turn.lastPolledSnapshot, text);
            if (delta) {
              turn.lastPolledSnapshot = text;
              if (!blockedByForeignOrStaleTurn) {
                turn.lastActivityAtMs = Date.now();
                this.emitCleanedRawTerminal(turn, delta);
              }
            } else if (text) {
              turn.lastPolledSnapshot = text;
            }
          }
          const info = await this.client.agentGet(this.targetName());
          const paneScreen = await this.readPaneScreenForBlocked();
          if (turn.promptSubmitted && paneScreen) {
            const paneDelta = diffTerminalSnapshot(turn.lastPolledPaneScreen, paneScreen);
            turn.lastPolledPaneScreen = paneScreen;
            if (paneDelta && !blockedByForeignOrStaleTurn) {
              turn.lastActivityAtMs = Date.now();
            }
          }
          const detectedReason = detectPaneShellBlockedReason(paneScreen) ?? detectPaneShellBlockedReason(text);
          const blockedReason = detectedReason && !this.isDismissedBlockedScreen(paneScreen || text)
            ? detectedReason
            : undefined;
          if (blockedReason) {
            this.handleAgentStatusUpdate('blocked', {
              ...info,
              agent_status: 'blocked',
              state_labels: { ...(info.state_labels ?? {}), blocked: blockedReason }
            }, paneScreen || text);
            return;
          }
          this.handleAgentStatusUpdate(info.agent_status, info);
        } catch {
          // Poll failures are transient while CLI is spinning up
        } finally {
          pollBusy = false;
        }
      };

      turn.pollTimer = setInterval(() => void runPoll(), this.pollIntervalMs);
      turn.pollTimer.unref?.();

      const refreshBaselineBeforeSubmit = async () => {
        if (!this.client) return;
        await this.drainSidecarSilently(true);
        if (this.sidecarTailer?.hasObservedUserTurns() && turn.sidecarTurnGate === 'open') {
          turn.sidecarTurnGate = 'awaiting_prompt';
        }
        if (!this.isPaneShellMode()) {
          try {
            const info = await this.client.agentGet(this.targetName());
            turn.initialCompletionSeq = info.completion_seq;
          } catch {
            // ignore
          }
        }
        try {
          const text = await this.readCurrentPaneText();
          turn.baselineSnapshot = text;
          turn.lastPolledSnapshot = text;
          turn.lastPolledPaneScreen = this.isPaneShellMode()
            ? text
            : await this.readPaneScreenForBlocked();
        } catch {
          // ignore
        }
      };

      const submitPromptWithRetry = async () => {
        if (this.isPaneShellMode()) {
          const paneId = this.meta.paneId;
          if (!paneId) throw new Error('Herdr shell pane is not initialized');
          const initialBlocked = this.meta.blocked
            ? (this.meta.blockedReason ?? 'Waiting for interactive terminal confirmation')
            : detectPaneShellBlockedReason(turn.baselineSnapshot);
          if (initialBlocked) {
            this.handleAgentStatusUpdate('blocked', {
              terminal_id: paneId,
              pane_id: paneId,
              workspace_id: this.meta.workspaceId ?? '',
              tab_id: this.meta.tabId ?? '',
              focused: false,
              revision: 0,
              agent_status: 'blocked',
              state_labels: { blocked: initialBlocked }
            }, turn.baselineSnapshot);
            await this.waitUntilUnblocked(turn);
            if (this.activeTurn !== turn || turn.interrupted || this.stopped) return undefined;
            await refreshBaselineBeforeSubmit();
          }
          if (isActiveSpinnerVisible(turn.baselineSnapshot)) {
            await this.waitUntilNotWorking(15_000, turn);
            if (this.activeTurn !== turn || turn.interrupted || this.stopped) return undefined;
            await refreshBaselineBeforeSubmit();
          }
          turn.promptSubmitted = true;
          turn.promptSubmittedAtMs = Date.now();
          turn.lastActivityAtMs = Date.now();
          try {
            if (effectivePrompt.includes('\n')) {
              await this.client!.paneSendText(paneId, effectivePrompt);
              await new Promise(r => setTimeout(r, 60));
              await this.client!.paneSendKeys(paneId, ['enter']);
            } else {
              await this.client!.paneSendInput(paneId, effectivePrompt, ['enter']);
            }
          } catch (err) {
            if (this.rejectedBlockedPrompt && isAgentGoneError(err)) throw this.cliExitAfterRejectionError();
            throw err;
          }
          return undefined;
        }

        // If CLI paused on a startup dialog (Codex update prompt / Agy folder trust), wait for user unblock first!
        let waitedForUnblock = false;
        let preInfo: HerdrAgentInfo | undefined;
        try {
          preInfo = await this.client!.agentGet(this.targetName());
          const paneText = await this.readPaneScreenForBlocked();
          const paneReason = detectPaneShellBlockedReason(paneText);
          if (paneReason) {
            this.handleAgentStatusUpdate('blocked', {
              ...preInfo,
              agent_status: 'blocked',
              state_labels: { ...(preInfo.state_labels ?? {}), blocked: paneReason }
            }, paneText);
            await this.waitUntilUnblocked(turn);
            waitedForUnblock = true;
          } else if (preInfo.agent_status === 'blocked' || this.meta.blocked) {
            this.handleAgentStatusUpdate('blocked', preInfo);
            await this.waitUntilUnblocked(turn);
            waitedForUnblock = true;
          }
        } catch {
          if (this.meta.blocked) {
            await this.waitUntilUnblocked(turn);
            waitedForUnblock = true;
          }
        }
        if (this.activeTurn !== turn || turn.interrupted || this.stopped) return undefined;
        // If another turn (e.g. manual Live Terminal input like `hi>`) is still running in the PTY,
        // wait for it to settle before capturing baseline and submitting our prompt.
        let waitedForBusy = false;
        try {
          const latestInfo = await this.client!.agentGet(this.targetName());
          const latestPane = await this.readPaneScreenForBlocked();
          if (latestInfo.agent_status === 'working' || isActiveSpinnerVisible(latestPane)) {
            await this.waitUntilNotWorking(15_000, turn);
            waitedForBusy = true;
          }
        } catch {
          // ignore
        }
        if (this.activeTurn !== turn || turn.interrupted || this.stopped) return undefined;
        if (waitedForUnblock || waitedForBusy) {
          await refreshBaselineBeforeSubmit();
        }

        const deadline = Date.now() + 8_000;
        while (this.activeTurn === turn && !turn.interrupted && !this.stopped && this.client) {
          try {
            turn.promptSubmitted = true;
            turn.promptSubmittedAtMs = Date.now();
            turn.lastActivityAtMs = Date.now();
            return await this.client.agentPrompt({
              target: this.meta.paneId ?? this.targetName(),
              text: effectivePrompt
            });
          } catch (err) {
            if (this.rejectedBlockedPrompt && isAgentGoneError(err)) throw this.cliExitAfterRejectionError();
            const isBlockedErr = err instanceof HerdrRpcError && (
              err.code === 'agent_blocked'
              || /blocked/i.test(err.message)
            );
            if (isBlockedErr && this.activeTurn === turn && !turn.interrupted && !this.stopped) {
              turn.promptSubmitted = false;
              const info = await this.client.agentGet(this.targetName()).catch(() => undefined);
              this.handleAgentStatusUpdate('blocked', info);
              await this.waitUntilUnblocked(turn);
              if (this.activeTurn !== turn || turn.interrupted || this.stopped) return undefined;
              await refreshBaselineBeforeSubmit();
              continue;
            }
            const notReady = err instanceof HerdrRpcError && err.code === 'agent_not_ready';
            if (!notReady || Date.now() >= deadline || this.activeTurn !== turn) {
              turn.promptSubmitted = false;
              throw err;
            }
            turn.promptSubmitted = false;
            await new Promise(r => setTimeout(r, 400));
          }
        }
        return undefined;
      };

      void submitPromptWithRetry()
        .then(agentInfo => {
          if (!agentInfo || this.activeTurn !== turn) return;
          if (agentInfo.agent_status === 'working') {
            turn.sawWorking = true;
          }
          this.handleAgentStatusUpdate(agentInfo.agent_status, agentInfo);
        })
        .catch(err => {
          if (this.activeTurn !== turn) return;
          this.activeTurn = undefined;
          this.clearTurnTimers(turn);
          reject(err instanceof Error ? err : new Error(String(err)));
        });
    });
  }

  async sendKeys(keys: string[]): Promise<void> {
    if (!this.client || !keys.length) return;
    const navOnly = isNavigationOnlyKeys(keys);
    if (!navOnly) this.lastKeysSentAtMs = Date.now();
    if (this.isPaneShellMode() && this.meta.paneId) {
      await this.client.paneSendKeys(this.meta.paneId, keys);
    } else {
      await this.client.agentSendKeys(this.targetName(), keys);
    }
    if (navOnly) {
      // Refresh blocked terminal preview after menu navigation (e.g. moving cursor from "No, exit" to "Yes, trust")
      if (this.meta.blocked && this.activeBlockedPermissionId) {
        const permId = this.activeBlockedPermissionId;
        const reason = this.meta.blockedReason ?? 'Waiting for interactive terminal confirmation';
        void new Promise(r => setTimeout(r, 120))
          .then(() => this.readCurrentPaneText())
          .then(text => {
            if (this.activeBlockedPermissionId !== permId || !this.meta.blocked) return;
            const preview = extractBlockedPanePreview(text);
            if (!preview) return;
            this.lastBlockedPreview = preview;
            const summary = summarizeHerderBlockedPrompt({
              title: reason,
              preview,
              cwd: this.agent.cwd
            });
            this.options.onEvent({
              type: 'permission_request',
              data: {
                id: permId,
                title: reason,
                status: 'pending',
                source: 'herder_blocked',
                paneId: this.meta.paneId,
                preview,
                blockedKind: summary.kind,
                blockedTier: summary.tier,
                previewReady: true,
                options: [
                  { id: 'approve', label: 'Approve', kind: 'allow_once' },
                  { id: 'reject', label: 'Cancel', kind: 'reject_once' }
                ]
              }
            });
          })
          .catch(() => undefined);
      }
      return;
    }
    if (this.meta.blocked) {
      this.clearPaneShellBlockedWatcher();
      this.activeBlockedPermissionId = undefined;
      this.lastBlockedPreview = undefined;
      this.emitMeta({ blocked: false, blockedReason: undefined });
    }
    this.notifyUnblockWaiters();
  }

  async resolvePermission(permissionId: string, approved: boolean): Promise<boolean> {
    if (!this.client) return false;
    if (this.activeBlockedPermissionId && this.activeBlockedPermissionId !== permissionId) {
      return false;
    }
    const liveScreen = (await this.readPaneScreenForBlocked()) || await this.readCurrentPaneTextWithTimeout(400);
    const screen = liveScreen || this.lastBlockedPreview || '';
    const kind = classifyHerderBlockedKind(this.meta.blockedReason, screen);
    const plan = planSemanticBlockedKeys({ kind, screen, approved });
    for (const navKey of plan.navigationKeys) {
      await this.sendControlKeys([navKey]);
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    await this.sendKeys(plan.commitKeys);
    this.rejectedBlockedPrompt = !approved;
    this.dismissedBlockedScreen = blockedScreenSignature(screen);
    return true;
  }

  private async sendControlKeys(keys: string[]): Promise<void> {
    if (!this.client || !keys.length) return;
    if (this.isPaneShellMode() && this.meta.paneId) {
      await this.client.paneSendKeys(this.meta.paneId, keys);
    } else {
      await this.client.agentSendKeys(this.targetName(), keys);
    }
  }

  private async waitUntilNotWorking(timeoutMs: number, turn?: ActiveTurnContext): Promise<boolean> {
    if (!this.client || this.stopped) return true;
    const deadline = Date.now() + timeoutMs;
    const stepMs = Math.min(140, Math.max(25, this.pollIntervalMs));
    while (Date.now() < deadline && !this.stopped) {
      if (turn && (this.activeTurn !== turn || turn.interrupted)) return true;
      try {
        if (this.isPaneShellMode()) {
          const text = await this.readCurrentPaneText();
          if (!isActiveSpinnerVisible(text)) return true;
        } else {
          const [info, paneText] = await Promise.all([
            this.client.agentGet(this.targetName()),
            this.readPaneScreenForBlocked()
          ]);
          if (info.agent_status !== 'working' && !isActiveSpinnerVisible(paneText)) return true;
        }
      } catch {
        return true;
      }
      await new Promise(resolve => setTimeout(resolve, stepMs));
    }
    return false;
  }

  private async clearTuiInputLine(): Promise<void> {
    if (!this.client || this.stopped) return;
    try {
      await this.sendControlKeys(['ctrl+e', 'ctrl+u']);
      await new Promise(resolve => setTimeout(resolve, Math.min(120, Math.max(20, this.pollIntervalMs))));
    } catch {
      // best effort
    }
  }

  async interrupt(): Promise<void> {
    this.needsInputLineClear = true;
    this.clearPaneShellBlockedWatcher();
    if (this.activeTurn) {
      this.activeTurn.interrupted = true;
    }
    if (this.meta.blocked || this.activeBlockedPermissionId) {
      this.activeBlockedPermissionId = undefined;
      this.lastBlockedPreview = undefined;
      this.emitMeta({ blocked: false, blockedReason: undefined });
    }
    this.notifyUnblockWaiters();
    if (this.client) {
      try {
        // Send Esc first for clean TUI turn cancellation (avoids killing CLIs that exit on Ctrl+C).
        await this.sendControlKeys(['esc']);
        const stoppedByEsc = await this.waitUntilNotWorking(Math.min(900, Math.max(120, this.pollIntervalMs * 3)));
        if (!stoppedByEsc && !this.stopped) {
          await this.sendControlKeys(['ctrl+c']);
          await this.waitUntilNotWorking(Math.min(1_000, Math.max(120, this.pollIntervalMs * 3)));
        }
        // Brief settle window so CLIs like Claude Code finish restoring any cancelled prompt into the input line,
        // then clear the line cleanly with Ctrl+E + Ctrl+U so the next turn starts from an empty prompt (BUG-23).
        if (!this.stopped) {
          await new Promise(resolve => setTimeout(resolve, Math.min(200, Math.max(30, this.pollIntervalMs))));
          await this.clearTuiInputLine();
        }
      } catch {
        // best effort
      }
    }
    if (this.activeTurn) {
      const turn = this.activeTurn;
      await this.finishActiveTurn(turn);
    }
  }

  async resume(): Promise<void> {
    await this.start();
  }

  async stop(options?: { discardSession?: boolean }): Promise<void> {
    this.stopped = true;
    this.started = false;
    this.clearPaneShellBlockedWatcher();
    this.notifyUnblockWaiters();
    if (this.activeTurn) {
      const turn = this.activeTurn;
      turn.interrupted = true;
      this.activeTurn = undefined;
      this.clearTurnTimers(turn);
      turn.resolve();
    }
    this.subscription?.close();
    this.subscription = undefined;
    if (options?.discardSession && this.client) {
      try {
        if (this.meta.paneId) await this.client.paneClose(this.meta.paneId);
        else if (this.meta.workspaceId) await this.client.workspaceClose(this.meta.workspaceId);
      } catch {
        // best effort
      }
      if (this.systemPromptFilePath) {
        try { rmSync(this.systemPromptFilePath, { force: true }); } catch { /* ignore */ }
        this.systemPromptFilePath = undefined;
      }
    }
  }
}
