import { execFile } from 'node:child_process';
import {
  isAgentIdentityLeakAsModel,
  isReversibleStewardLog,
  isStewardProposalCard,
  isStewardSession,
  LOCAL_NODE_ID,
  now,
  RuntimeError,
  sanitizeStewardModel,
  STEWARD_SESSION_SOURCE,
  type Session
} from '@agent-dock/agent-dock-shared';
import type { AssistantTask } from '../assistant/types.js';
import type { CopilotHubStore } from './store.js';
import type {
  DecisionInboxCard,
  StewardActionProposal,
  StewardAgentOption,
  StewardApplyProposalInput,
  StewardApplyProposalOutcome,
  StewardConfigPatch,
  StewardLogDiff,
  StewardLogEntry,
  StewardProposalKind,
  StewardProposalWorkstreamItem,
  StewardState,
  StewardTriggerMode,
  StewardUsageSummary,
  WorkstreamBall,
  WorkstreamDeliverable,
  WorkstreamRecord,
  WorkstreamReworkInput,
  WorkstreamReworkOutcome,
  WorkstreamSessionView,
  WorkstreamTaskView,
  WorkstreamView,
  WorkstreamsSnapshot
} from './types.js';

const STATE_KEY = 'steward.state';
const IGNORED_KEY = 'steward.ignored_tasks';
const IGNORED_SESSIONS_KEY = 'steward.ignored_sessions';
const REJECTED_KEY = 'steward.rejected_links';
const IGNORE_RESTORE_KEY = 'steward.ignore_restore';
const CARD_TITLES_KEY = 'steward.card_titles';
const MAX_ROUNDS = 80;
const CONTEXT_TOKEN_BUDGET = 60_000;
const REGEN_CONTEXT_PERCENT = 70;
const DAILY_BUDGET = 120;
const MILESTONE_DEBOUNCE_MS = 8_000;
const CHATTER_WINDOW_MS = 3 * 60_000;
const PERIODIC_MS = 5 * 60_000;
const STALL_MS = 24 * 60 * 60_000;
const SIMILARITY_THRESHOLD = 0.34;
const CARD_SIMILARITY_THRESHOLD = 0.3;
const EPHEMERAL_GRACE_MS = 10 * 60_000;

/** 一次性杂活识别：纯问答 / 翻译 / 汇率 / 概念解释，且没有落下任何分支产物。 */
const EPHEMERAL_TITLE_RE = /(多少钱|汇率|换算|是什么|什么意思|解释一下|翻译|查一下|查下|几点|天气|what is|translate|convert|how much)/i;

const EMPTY_USAGE: StewardUsageSummary = {
  sessionInputTokens: 0,
  sessionOutputTokens: 0,
  sessionCacheReadTokens: 0,
  sessionTotalTokens: 0,
  todayTotalTokens: 0,
  todayTurns: 0,
  todayCostUsd: 0
};

interface PersistedStewardState {
  enabled: boolean;
  autoTrack: boolean;
  includeRegularSessions: boolean;
  confirmedAt?: string;
  sessionId?: string;
  ancestorSessionIds: string[];
  agentId?: string;
  model?: string;
  reasoningEffort?: string;
  generation: number;
  rounds: number;
  tokens: number;
  callsToday: number;
  callsDay: string;
  lastSyncAt?: string;
  lastError?: string;
  mode: StewardTriggerMode;
}

export interface GitInfo {
  repoRoot: string;
  branch: string;
  defaultBranch: string;
  ahead: number;
}

export type GitProbe = (cwd: string) => Promise<GitInfo | undefined>;

/**
 * 方案 2A：受控真实 ACP 管家会话适配器。
 * 管家复用平台真实 ACP Runtime 创建 `source="steward"` 托管会话，实时产出思考/工具/回复与真实 Token 用量，
 * 并通过中断接口保证用户关闭开关或点击停止时立即停烧 Token。
 */
export interface StewardAcpAdapter {
  listAgents(): Promise<StewardAgentOption[]>;
  /** 可选：非侵入读取指定 Agent 已缓存/配置的合法模型 ID 集合（不得触发子进程冷探测）。 */
  getKnownModelIds?(agentId: string): Promise<readonly string[] | undefined>;
  getSession(sessionId: string): Promise<Session | undefined>;
  startSession(input: {
    agentId: string;
    cwd: string;
    model?: string;
    reasoningEffort?: string;
    systemPrompt: string;
    source: typeof STEWARD_SESSION_SOURCE;
    sourceId: string;
    title: string;
  }): Promise<Session>;
  sendTurn(
    sessionId: string,
    displayPrompt: string,
    agentPrompt: string
  ): Promise<{ taskId: string; text: string; status: string; error?: string }>;
  setModel?(sessionId: string, model: string): Promise<void>;
  setReasoningEffort?(sessionId: string, effort: string): Promise<void>;
  interrupt(sessionId: string): Promise<void>;
  stopSession(sessionId: string): Promise<void>;
  archiveSession(sessionId: string): Promise<void>;
  getUsage(sessionIds: string[], todayIsoDate: string): Promise<StewardUsageSummary>;
  /** 可选：写入一条 0 Token 系统执行回执到管家 ACP 会话（用户确认/驳回提案后的闭环回写）。 */
  recordReceipt?(sessionId: string, prompt: string, receiptText: string): Promise<void>;
}

export type StewardSessionRecord = Session & {
  nodeId?: string;
  nodeName?: string;
};

export interface BoardStewardDeps {
  store: CopilotHubStore;
  listTasks(): AssistantTask[];
  /** 解耦主会话模式后：读取普通会话列表（自动过滤 source="steward" 与主会话，可含远端节点会话）。 */
  listSessions?(): Promise<StewardSessionRecord[]> | StewardSessionRecord[];
  /** 可选：根据远端 nodeId 解析友好节点名称（供事项总览展示 `@节点名`）。 */
  resolveNodeName?(nodeId: string): string | undefined;
  /** 可选归档普通会话（用于用户确认执行管家的「归档冗余会话」或「联动归档」建议卡）。 */
  archiveSession?(sessionId: string): Promise<void>;
  /** 可选取消归档普通会话（用于一键撤销已归档的关联会话）。 */
  unarchiveSession?(sessionId: string): Promise<void>;
  /** 打回重看 / 返工：向绑定的 AssistantTask 派发返工续做指令。 */
  reworkAssistantTask?(taskId: string, reason: string): Promise<{ taskId: string; sessionId?: string }>;
  /** 打回重看 / 返工：向关联的普通会话派发打回重查指令（若已归档应自动恢复）。 */
  dispatchSessionMessage?(sessionId: string, prompt: string): Promise<void>;
  mainSessionId(): string | undefined;
  pendingCards(sessionId: string): Promise<DecisionInboxCard[]>;
  defaultCwd?: string;
  acp?: StewardAcpAdapter;
  git?: GitProbe;
  onChanged?(): void;
  log?: { warn(message: string): void };
}

function runGit(cwd: string, args: string[]): Promise<string | undefined> {
  return new Promise(resolve => {
    execFile('git', ['-C', cwd, ...args], { timeout: 3_000, maxBuffer: 256 * 1024 }, (error, stdout) => {
      resolve(error ? undefined : String(stdout).trim());
    });
  });
}

/** 只读 git 探测：当前分支、默认分支与未合入提交数。绝不执行任何写操作。 */
export const defaultGitProbe: GitProbe = async cwd => {
  const head = await runGit(cwd, ['rev-parse', '--show-toplevel', '--abbrev-ref', 'HEAD']);
  if (!head) return undefined;
  const [repoRoot, branch] = head.split('\n').map(line => line.trim());
  if (!repoRoot || !branch || branch === 'HEAD') return undefined;
  const hasMain = await runGit(cwd, ['rev-parse', '--verify', '--quiet', 'refs/heads/main']);
  const defaultBranch = hasMain ? 'main' : (await runGit(cwd, ['rev-parse', '--verify', '--quiet', 'refs/heads/master'])) ? 'master' : 'main';
  if (branch === defaultBranch) return { repoRoot, branch, defaultBranch, ahead: 0 };
  const count = await runGit(cwd, ['rev-list', '--count', `${defaultBranch}..HEAD`]);
  return { repoRoot, branch, defaultBranch, ahead: Number(count) || 0 };
};

export function tokenize(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();
  for (const word of lower.match(/[a-z0-9][a-z0-9._/-]{1,}/g) ?? []) tokens.add(word);
  const cjk = lower.replace(/[^\u4e00-\u9fff]/g, '');
  for (let i = 0; i < cjk.length - 1; i++) tokens.add(cjk.slice(i, i + 2));
  return tokens;
}

function overlap(a: string, b: string): { shared: number; score: number } {
  const left = tokenize(a);
  const right = tokenize(b);
  if (!left.size || !right.size) return { shared: 0, score: 0 };
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return { shared, score: shared / Math.min(left.size, right.size) };
}

export function similarity(a: string, b: string): number {
  return overlap(a, b).score;
}

/** 卡片 ↔ 事项的相似度归并：除比例达标外还要求至少 2 个共同词元，避免「发布」这类单个高频词就把卡片挂错事项。 */
export function cardMatches(cardTitle: string, title: string, threshold: number): boolean {
  const { shared, score } = overlap(cardTitle, title);
  return shared >= 2 && score >= threshold;
}

function taskTitle(task: Pick<AssistantTask, 'title' | 'stageTitle'>) {
  return (task.stageTitle?.trim() || task.title.trim());
}

function sessionTitle(session: Pick<Session, 'id' | 'title' | 'customTitle' | 'agentTitle'>) {
  return (session.customTitle?.trim() || session.title?.trim() || session.agentTitle?.trim() || session.id);
}

function shortTitle(text: string, max = 28) {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/** 停在「等你处理」的便签里，哪些其实是执行受阻（出错 / 中断 / 超时），而不是在问你问题。 */
function stoppedReason(task: AssistantTask): string | undefined {
  if (task.state !== 'needs_user') return undefined;
  switch (task.lastStopReason) {
    case 'failed': return '出错中断了';
    case 'interrupted': return '被中断了';
    case 'timeout': return '执行超时了';
    default: return undefined;
  }
}

/** 普通会话的受阻原因识别。 */
function sessionBlockedReason(session: Session): string | undefined {
  if (session.state === 'failed') return '出错中断了';
  if (session.state === 'interrupted' && session.interruptIntent !== 'user') return '意外中断了';
  return undefined;
}

function isSessionRunning(session: Session): boolean {
  return session.state === 'starting' || session.state === 'thinking' || session.state === 'running_tool' || session.state === 'interrupting';
}

function isSessionNeedsUser(session: Session): boolean {
  return session.state === 'waiting_for_permission' || (session.state === 'interrupted' && session.interruptIntent === 'user');
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

const TRACKED_FIELDS: Array<keyof WorkstreamRecord> = [
  'title', 'titleLocked', 'status', 'ball', 'stage', 'stageTrail', 'stageIndex', 'progress', 'nextAction',
  'pinned', 'stalledSince', 'deliverables', 'cardIds', 'completionProposed', 'closedAt', 'closedBy'
];

function pick(ws: WorkstreamRecord, keys: Array<keyof WorkstreamRecord>): Partial<WorkstreamRecord> {
  const out: Record<string, unknown> = {};
  for (const key of keys) out[key] = ws[key] === undefined ? null : JSON.parse(JSON.stringify(ws[key]));
  return out as Partial<WorkstreamRecord>;
}

function applyFields(ws: WorkstreamRecord, fields: Partial<WorkstreamRecord>): WorkstreamRecord {
  const next: Record<string, unknown> = { ...ws };
  for (const [key, value] of Object.entries(fields)) {
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next as unknown as WorkstreamRecord;
}

export interface ParsedStewardDirective {
  workstreams: Array<{ id: string; progress?: string; next?: string }>;
  proposals: Array<{
    kind: StewardProposalKind;
    summary: string;
    reason?: string;
    workstreamIds?: string[];
    sessionIds?: string[];
    targetTitle?: string;
    archiveLinkedSessions?: boolean;
  }>;
  preferences: string[];
}

const VALID_PROPOSAL_KINDS = new Set<StewardProposalKind>([
  'close_workstreams',
  'reopen_workstreams',
  'rename_workstream',
  'archive_sessions'
]);

/** 从管家 ACP 回复里提取结构化 `steward-update` 指令块（解析容错，绝不因普通对话抛错）。 */
export function parseStewardDirective(text: string): ParsedStewardDirective {
  const empty: ParsedStewardDirective = { workstreams: [], proposals: [], preferences: [] };
  if (!text?.trim()) return empty;
  const fenced = /```(?:json\s+steward-update|steward-update|json)\s*\n([\s\S]*?)\n```/i.exec(text);
  const raw = fenced?.[1]?.trim();
  if (!raw) return empty;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const workstreams = Array.isArray(parsed.workstreams)
      ? parsed.workstreams
          .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && typeof (item as Record<string, unknown>).id === 'string')
          .map(item => ({
            id: String(item.id),
            ...(typeof item.progress === 'string' && item.progress.trim() ? { progress: shortTitle(item.progress, 90) } : {}),
            ...(typeof item.next === 'string' && item.next.trim() ? { next: shortTitle(item.next, 70) } : {})
          }))
      : [];
    const proposals = Array.isArray(parsed.proposals)
      ? parsed.proposals
          .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && VALID_PROPOSAL_KINDS.has(item.kind as StewardProposalKind) && typeof item.summary === 'string' && Boolean(item.summary.trim()))
          .map(item => ({
            kind: item.kind as StewardProposalKind,
            summary: shortTitle(String(item.summary), 120),
            ...(typeof item.reason === 'string' && item.reason.trim() ? { reason: shortTitle(item.reason, 200) } : {}),
            ...(Array.isArray(item.workstreamIds) ? { workstreamIds: item.workstreamIds.filter((id): id is string => typeof id === 'string') } : {}),
            ...(Array.isArray(item.sessionIds) ? { sessionIds: item.sessionIds.filter((id): id is string => typeof id === 'string') } : {}),
            ...(typeof item.targetTitle === 'string' && item.targetTitle.trim() ? { targetTitle: shortTitle(item.targetTitle, 80) } : {}),
            ...(item.archiveLinkedSessions === true ? { archiveLinkedSessions: true } : {})
          }))
      : [];
    const preferences = Array.isArray(parsed.preferences)
      ? parsed.preferences.filter((item): item is string => typeof item === 'string' && Boolean(item.trim())).map(item => item.trim().slice(0, 400))
      : [];
    return { workstreams, proposals, preferences };
  } catch {
    return empty;
  }
}

export function buildStewardSystemPrompt(): string {
  return [
    '你是 AgentDock 的独立「看板管家」（Board Steward），运行在受控的托管 ACP 会话中。',
    '',
    '【职责与红线】',
    '1. 你负责梳理事项总览（Workstreams）、解释每个事项的真实进展与下一步建议、并主动识别可收尾事项或执行用户的自然语言筛选/批量收尾指令（例如「帮我完结掉 agent-dock 以外的事项」「把已合入且超过 2 天没动的事项都收尾」）。',
    '2. 严禁修改任何业务代码、严禁执行 git 写操作（commit/checkout/merge/push 等）、严禁派发侧边会话、严禁代答用户询问卡。',
    '3. Agentic 完结与默认确认原则：完结是你可以主动发起的 Agentic 动作，但默认必须经用户确认放行（绝不可静默直接完结或声称已关闭）。通过 `proposals` 产出结构化待确认卡片后，它会自动同步进入「管家抽屉」「事项总览」与「待拍板（决策收件箱）」；用户确认后由服务端真正执行完结、记录可一键撤销的审计日志，并把执行回执写回本会话。',
    '4. 风险透明：筛选目标时务必逐项检查 `unmerged`（未合入分支）、`aheadCount`、`activeTaskCount`、`activeSessionCount` 与 `inactiveHours`，把风险明确写入中文说明和提案 `reason`。',
    '5. 你的思考过程与回复都会实时展示给用户：请保持透明、简洁、有理有据，不要照抄冗长日志。',
    '',
    '【可选结构化输出协议】',
    '在面向用户的简明中文说明之后，如需更新事项人话进展或发起待用户确认的 Agentic 动作，请附带一个 ```json steward-update 代码块：',
    '```json steward-update',
    '{',
    '  "workstreams": [{ "id": "ws_xxx", "progress": "不超过70字的人话进展", "next": "不超过50字的下一步建议（AI推进中时留空）" }],',
    '  "proposals": [{ "kind": "close_workstreams|reopen_workstreams|rename_workstream|archive_sessions", "summary": "一句清晰的建议标题", "reason": "筛选依据与风险提示", "workstreamIds": ["ws_xxx"], "sessionIds": ["ses_xxx"], "targetTitle": "可选新标题", "archiveLinkedSessions": false }],',
    '  "preferences": ["可选：用户新提出的长期整理偏好"]',
    '}',
    '```'
  ].join('\n');
}

/**
 * 独立「看板管家」（方案 2A · 受控真实 ACP 会话 + 双源统一 + 全开关默认关闭与 100% 无损可逆）：
 *
 * - 铁律 1：总开关 `enabled`、后台自动追踪 `autoTrack`、普通会话纳管 `includeRegularSessions` 全部默认 OFF；
 *   daemon 启动不跑任何 startup / periodic / debounce LLM 或 ACP 轮次，确保未确认开启前 0 后台 Token 消耗。
 * - 铁律 2：关闭总开关或自动追踪时立即清零定时器并中断（interrupt）正在运行的管家 ACP 轮次，同时无损保留所有事项快照、偏好与历史 Trace。
 * - 铁律 3：解耦主会话模式，统一处理 AssistantTask 与普通 Session（排除 source="steward" 防递归，排除已被 Task 绑定的 session 防重复）。
 */
export class BoardStewardService {
  private syncing = false;
  private currentTrigger: 'event' | 'periodic' | 'manual' | 'chat' | undefined;
  private abortRequested = false;
  private resyncRequested = false;
  private milestoneTimer: NodeJS.Timeout | undefined;
  private chatterTimer: NodeJS.Timeout | undefined;
  private periodicTimer: NodeJS.Timeout | undefined;
  private stopped = false;
  private readonly git: GitProbe;
  private lastAcpFingerprint = '';
  private cachedSessions = new Map<string, StewardSessionRecord>();

  constructor(private readonly deps: BoardStewardDeps) {
    this.git = deps.git ?? defaultGitProbe;
  }

  /** 启动服务：仅在用户已显式开启总开关 + 后台自动追踪时才挂载定时窗口；严禁启动时静默跑 LLM/ACP。 */
  start() {
    this.stopped = false;
    this.syncTimers();
  }

  stop() {
    this.stopped = true;
    this.clearAllTimers();
  }

  private clearAllTimers() {
    for (const timer of [this.milestoneTimer, this.chatterTimer, this.periodicTimer]) {
      if (timer) clearTimeout(timer);
    }
    this.milestoneTimer = undefined;
    this.chatterTimer = undefined;
    this.periodicTimer = undefined;
    this.resyncRequested = false;
  }

  private syncTimers() {
    if (this.stopped) return;
    const state = this.readState();
    if (!state.enabled || !state.autoTrack) {
      this.clearAllTimers();
      return;
    }
    if (state.mode === 'hybrid' || state.mode === 'periodic_batch') {
      if (!this.periodicTimer) this.schedulePeriodic();
    } else if (this.periodicTimer) {
      clearTimeout(this.periodicTimer);
      this.periodicTimer = undefined;
    }
  }

  private readState(): PersistedStewardState {
    const stored = this.deps.store.getJson<Partial<PersistedStewardState>>(STATE_KEY, {});
    return {
      enabled: stored.enabled === true,
      autoTrack: stored.autoTrack === true,
      includeRegularSessions: stored.includeRegularSessions === true,
      ...(stored.confirmedAt ? { confirmedAt: stored.confirmedAt } : {}),
      ...(stored.sessionId ? { sessionId: stored.sessionId } : {}),
      ancestorSessionIds: Array.isArray(stored.ancestorSessionIds) ? stored.ancestorSessionIds.filter((id): id is string => typeof id === 'string') : [],
      ...(stored.agentId ? { agentId: stored.agentId } : {}),
      ...(stored.model ? { model: stored.model } : {}),
      ...(stored.reasoningEffort ? { reasoningEffort: stored.reasoningEffort } : {}),
      generation: stored.generation ?? 1,
      rounds: stored.rounds ?? 0,
      tokens: stored.tokens ?? 0,
      callsToday: stored.callsDay === today() ? stored.callsToday ?? 0 : 0,
      callsDay: today(),
      ...(stored.lastSyncAt ? { lastSyncAt: stored.lastSyncAt } : {}),
      ...(stored.lastError ? { lastError: stored.lastError } : {}),
      mode: stored.mode ?? 'hybrid'
    };
  }

  private writeState(state: PersistedStewardState) {
    this.deps.store.setJson(STATE_KEY, state);
  }

  private schedulePeriodic() {
    if (this.periodicTimer) clearTimeout(this.periodicTimer);
    this.periodicTimer = setTimeout(() => {
      this.periodicTimer = undefined;
      const state = this.readState();
      if (!this.stopped && state.enabled && state.autoTrack && (state.mode === 'hybrid' || state.mode === 'periodic_batch')) {
        void this.sync('periodic');
        this.schedulePeriodic();
      }
    }, PERIODIC_MS);
    this.periodicTimer.unref?.();
  }

  /**
   * 混合触发：严格受 `enabled && autoTrack` 与 `includeRegularSessions` 双重硬门禁约束。
   * 任一门禁为关闭态时直接丢弃事件，确保 0 后台 Token 消耗。
   */
  notifyActivity(milestone: boolean, sourceKind: 'task' | 'session' | 'card' = 'task') {
    if (this.stopped) return;
    const state = this.readState();
    if (!state.enabled || !state.autoTrack) return;
    if (sourceKind === 'session' && !state.includeRegularSessions) return;
    if (state.mode === 'manual_only' || state.mode === 'periodic_batch') return;
    if (milestone || state.mode === 'event_debounced') {
      if (this.milestoneTimer) clearTimeout(this.milestoneTimer);
      this.milestoneTimer = setTimeout(() => {
        this.milestoneTimer = undefined;
        void this.sync('event');
      }, MILESTONE_DEBOUNCE_MS);
      this.milestoneTimer.unref?.();
      return;
    }
    if (this.chatterTimer) return;
    this.chatterTimer = setTimeout(() => {
      this.chatterTimer = undefined;
      void this.sync('event');
    }, CHATTER_WINDOW_MS);
    this.chatterTimer.unref?.();
  }

  private log(entry: Omit<StewardLogEntry, 'id' | 'createdAt' | 'generation'> & { generation?: number }) {
    return this.deps.store.addLog({ generation: entry.generation ?? this.readState().generation, ...entry });
  }

  private changed() {
    try { this.deps.onChanged?.(); } catch { /* 推送失败不影响梳理 */ }
  }

  private isEphemeralTitle(title: string, isClosed: boolean, git: GitInfo | undefined): boolean {
    if (git && git.branch !== git.defaultBranch) return false;
    if (!isClosed) return false;
    return EPHEMERAL_TITLE_RE.test(title);
  }

  private shouldDeferTitle(title: string, isClosed: boolean, createdAt: string, git: GitInfo | undefined): boolean {
    if (git && git.branch !== git.defaultBranch) return false;
    if (isClosed) return false;
    if (!EPHEMERAL_TITLE_RE.test(title)) return false;
    return Date.now() - Date.parse(createdAt) < EPHEMERAL_GRACE_MS;
  }

  private async getKnownModelIdSet(agentId: string | undefined): Promise<ReadonlySet<string> | undefined> {
    if (!agentId || !this.deps.acp?.getKnownModelIds) return undefined;
    const ids = await this.deps.acp.getKnownModelIds(agentId).catch(() => undefined);
    if (!ids?.length) return undefined;
    const set = new Set(ids.map(item => item.trim()).filter(Boolean));
    return set.size > 0 ? set : undefined;
  }

  /** 清洗持久化状态里的脏 model（如旧版本落盘的 Agent 展示名/ID 或 `'rules'`），返回是否发生清理。 */
  private sanitizePersistedModel(
    state: PersistedStewardState,
    agents: readonly StewardAgentOption[],
    validModelIds?: ReadonlySet<string>
  ): boolean {
    if (state.model === undefined) return false;
    const cleaned = sanitizeStewardModel(state.model, agents, validModelIds);
    if (cleaned === state.model) return false;
    if (cleaned) state.model = cleaned;
    else delete state.model;
    return true;
  }

  /**
   * 全可逆开关配置更新：
   * - 开启总开关或开启后台自动追踪必须带 `confirmed: true`；
   * - 关闭总开关立即清零定时器并中断运行中的 ACP 轮次，同时无损保留所有事项快照、偏好与历史 Trace；
   * - 切换 Agent 时清理不兼容的旧模型/思考深度，安全归档旧托管会话，下一轮按新 Agent 惰性启动（不静默烧 Token）。
   */
  async updateConfig(patch: StewardConfigPatch): Promise<WorkstreamsSnapshot> {
    const initial = this.readState();
    const enablingMaster = patch.enabled === true && !initial.enabled;
    const enablingAutoTrack = patch.autoTrack === true && !initial.autoTrack;

    if (enablingMaster && patch.confirmed !== true) {
      throw new RuntimeError('STEWARD_CONFIRMATION_REQUIRED', '开启看板管家需要用户明确确认（将使用所选 Agent 并消耗 Token）', 400);
    }
    if (enablingAutoTrack && patch.confirmed !== true) {
      throw new RuntimeError('STEWARD_CONFIRMATION_REQUIRED', '开启后台自动追踪需要用户明确确认（变更时会自动触发整理并消耗 Token）', 400);
    }

    const needsAgentValidation = Boolean(
      this.deps.acp
      && (patch.agentId !== undefined || patch.model !== undefined || initial.model !== undefined)
    );
    const agents = needsAgentValidation
      ? await this.deps.acp!.listAgents().catch(() => [] as StewardAgentOption[])
      : [];
    const existingSession = needsAgentValidation && initial.sessionId
      ? await this.deps.acp!.getSession(initial.sessionId).catch(() => undefined)
      : undefined;

    // 若上方执行了异步查询，重新读取最新状态，防止并发 updateConfig 互相覆盖开关字段。
    const state = needsAgentValidation ? this.readState() : initial;
    const turningOffMaster = patch.enabled === false && state.enabled;
    const turningOffAutoTrack = patch.autoTrack === false && state.autoTrack;
    const prevRegular = state.includeRegularSessions;
    const prevAgentId = state.agentId;
    const prevModel = state.model;
    const prevReasoningEffort = state.reasoningEffort;
    const effectivePrevAgentId = prevAgentId ?? existingSession?.agentId ?? agents[0]?.id;

    if (patch.agentId !== undefined) {
      const nextAgentId = patch.agentId.trim() || undefined;
      if (nextAgentId && agents.length > 0 && !agents.some(item => item.id === nextAgentId)) {
        throw new RuntimeError('STEWARD_AGENT_NOT_FOUND', `未找到可用的 Agent：${nextAgentId}`, 400);
      }
      if (nextAgentId) state.agentId = nextAgentId;
      else delete state.agentId;
    }

    const effectiveTargetAgentId = state.agentId ?? effectivePrevAgentId ?? agents[0]?.id;
    const agentChanged = Boolean(
      patch.agentId !== undefined
      && effectivePrevAgentId
      && state.agentId
      && effectivePrevAgentId !== state.agentId
    );
    const knownModelIds = needsAgentValidation
      ? await this.getKnownModelIdSet(effectiveTargetAgentId)
      : undefined;

    // 若再次经历了异步查询，同步合并最新并发开关字段，保持目标 agentId 一致。
    if (knownModelIds !== undefined || needsAgentValidation) {
      const latest = this.readState();
      state.enabled = latest.enabled;
      state.autoTrack = latest.autoTrack;
      state.includeRegularSessions = latest.includeRegularSessions;
      state.mode = latest.mode;
      if (latest.confirmedAt) state.confirmedAt = latest.confirmedAt;
    }

    // 先清洗可能已落盘的历史脏 model，防止旧脏值在本次配置保存后继续残留。
    this.sanitizePersistedModel(state, agents, knownModelIds);

    if (patch.model !== undefined) {
      const rawModel = patch.model.trim();
      if (!rawModel || rawModel === 'rules') {
        delete state.model;
      } else if (isAgentIdentityLeakAsModel(rawModel, agents, knownModelIds)) {
        throw new RuntimeError('INVALID_STEWARD_MODEL', '不能将 Agent 展示名或标识保存为模型 ID，请从该 Agent 的可用模型列表中选择', 400);
      } else {
        state.model = rawModel;
      }
    } else if (agentChanged) {
      // 跨 Agent 切换且未同时指定目标模型时，清空旧 Agent 的模型，避免不兼容模型 ID 残留。
      delete state.model;
    }

    if (patch.reasoningEffort !== undefined) {
      const rawEffort = patch.reasoningEffort.trim();
      if (rawEffort) state.reasoningEffort = rawEffort;
      else delete state.reasoningEffort;
    } else if (agentChanged) {
      // 跨 Agent 切换且未同时指定思考深度时，清空旧 Agent 的思考深度。
      delete state.reasoningEffort;
    }

    if (patch.mode !== undefined) state.mode = patch.mode;
    if (patch.includeRegularSessions !== undefined) state.includeRegularSessions = patch.includeRegularSessions;
    if (patch.enabled !== undefined) state.enabled = patch.enabled;
    if (patch.autoTrack !== undefined) state.autoTrack = patch.autoTrack;
    if (enablingMaster || enablingAutoTrack) {
      state.confirmedAt = state.confirmedAt ?? now();
      delete state.lastError;
    }

    // 更换 Agent 时优雅中断/归档旧托管会话并换代，下一轮自动按新 Agent 惰性启动（不静默偷跑 Token）；
    // 未换 Agent 时对在线会话热切合法模型/思考深度。
    if (agentChanged) {
      this.lastAcpFingerprint = '';
      delete state.lastError;
      if (state.sessionId) {
        const oldSessionId = state.sessionId;
        if (this.syncing) {
          this.abortRequested = true;
          await this.deps.acp?.interrupt(oldSessionId).catch(() => undefined);
          this.syncing = false;
          this.currentTrigger = undefined;
        }
        if (!state.ancestorSessionIds.includes(oldSessionId)) state.ancestorSessionIds.push(oldSessionId);
        delete state.sessionId;
        state.generation += 1;
        state.rounds = 0;
        state.tokens = 0;
        await this.deps.acp?.archiveSession(oldSessionId).catch(() => undefined);
      }
    } else if (state.sessionId) {
      if (patch.model !== undefined) {
        const resolvedAgentModel = sanitizeStewardModel(
          agents.find(a => a.id === effectiveTargetAgentId)?.model,
          agents,
          knownModelIds
        );
        const liveTargetModel = state.model ?? resolvedAgentModel;
        if (liveTargetModel && liveTargetModel !== prevModel) {
          await this.deps.acp?.setModel?.(state.sessionId, liveTargetModel).catch(error => {
            this.deps.log?.warn(`热切管家模型失败：${error instanceof Error ? error.message : String(error)}`);
          });
        }
      }
      if (patch.reasoningEffort !== undefined && state.reasoningEffort && state.reasoningEffort !== prevReasoningEffort) {
        await this.deps.acp?.setReasoningEffort?.(state.sessionId, state.reasoningEffort).catch(error => {
          this.deps.log?.warn(`热切管家思考深度失败：${error instanceof Error ? error.message : String(error)}`);
        });
      }
    }

    this.writeState(state);

    if (turningOffMaster) {
      this.clearAllTimers();
      this.abortRequested = true;
      if (state.sessionId) {
        await this.deps.acp?.interrupt(state.sessionId).catch(() => undefined);
      }
      this.syncing = false;
      this.currentTrigger = undefined;
      this.log({
        action: 'toggle_off',
        actor: 'user',
        summary: '已关闭看板管家：后台已彻底停止（0 Token 消耗），事项快照、偏好与历史会话 Trace 均已无损保留。'
      });
    } else if (enablingMaster) {
      this.abortRequested = false;
      this.log({
        action: 'toggle_on',
        actor: 'user',
        summary: `已确认开启看板管家（${state.autoTrack ? '后台自动追踪' : '仅手动触发'}${state.includeRegularSessions ? ' · 含普通会话列表' : ''}）。`
      });
    } else if (turningOffAutoTrack) {
      this.clearAllTimers();
      if (this.syncing && this.currentTrigger !== 'manual' && this.currentTrigger !== 'chat' && state.sessionId) {
        this.abortRequested = true;
        await this.deps.acp?.interrupt(state.sessionId).catch(() => undefined);
        this.syncing = false;
        this.currentTrigger = undefined;
      }
      this.log({
        action: 'auto_track_off',
        actor: 'user',
        summary: '已关闭后台自动追踪：切换为仅手动触发（0 后台 Token 消耗）。'
      });
    } else if (enablingAutoTrack) {
      this.log({
        action: 'auto_track_on',
        actor: 'user',
        summary: '已开启后台自动会话追踪（可随时一键关闭）。'
      });
    }

    if (agentChanged && !enablingMaster) {
      const prevName = agents.find(item => item.id === effectivePrevAgentId)?.name ?? effectivePrevAgentId;
      const nextName = agents.find(item => item.id === state.agentId)?.name ?? state.agentId;
      this.log({
        action: 'switch_agent',
        actor: 'user',
        summary: `已切换看板管家 Agent：${prevName} → ${nextName}（下一轮自动按新 Agent 启动，不静默消耗 Token）。`
      });
    }

    if (patch.includeRegularSessions !== undefined && patch.includeRegularSessions !== prevRegular) {
      this.log({
        action: patch.includeRegularSessions ? 'regular_sessions_on' : 'regular_sessions_off',
        actor: 'user',
        summary: patch.includeRegularSessions
          ? '已开启「纳管普通会话列表」：普通对话会话也将按分支与主题归入事项总览。'
          : '已关闭「纳管普通会话列表」：停止追踪新普通会话，已有事项快照无损保留。'
      });
    }

    this.syncTimers();
    this.changed();
    return this.snapshotWithModel();
  }

  /** 即时中止运行中的管家 ACP 轮次。 */
  async stopRun(): Promise<WorkstreamsSnapshot> {
    const state = this.readState();
    this.abortRequested = true;
    this.resyncRequested = false;
    if (state.sessionId) {
      await this.deps.acp?.interrupt(state.sessionId).catch(() => undefined);
    }
    if (this.syncing) {
      this.syncing = false;
      this.currentTrigger = undefined;
      this.log({
        action: 'stop',
        actor: 'user',
        summary: '已手动中止正在执行的看板管家轮次。'
      });
    }
    this.changed();
    return this.snapshotWithModel();
  }

  async sync(trigger: 'event' | 'periodic' | 'manual' = 'manual'): Promise<WorkstreamsSnapshot> {
    const state = this.readState();
    if (!state.enabled) {
      if (trigger === 'manual') {
        throw new RuntimeError('STEWARD_DISABLED', '看板管家当前处于关闭状态，请先确认开启后再执行梳理', 409);
      }
      return this.snapshot();
    }
    if (trigger !== 'manual' && !state.autoTrack) {
      return this.snapshot();
    }
    if (this.syncing) {
      this.resyncRequested = true;
      return this.snapshot();
    }
    this.syncing = true;
    this.currentTrigger = trigger;
    this.abortRequested = false;
    this.changed();
    try {
      await this.runSync(trigger);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const latest = this.readState();
      latest.lastError = msg;
      this.writeState(latest);
      this.deps.log?.warn(`看板管家梳理失败：${msg}`);
    } finally {
      this.syncing = false;
      this.currentTrigger = undefined;
      this.changed();
      const after = this.readState();
      if (this.resyncRequested && !this.stopped && !this.abortRequested && after.enabled && after.autoTrack) {
        this.resyncRequested = false;
        setTimeout(() => { void this.sync('event'); }, 1_000).unref?.();
      } else {
        this.resyncRequested = false;
      }
    }
    return this.snapshotWithModel();
  }

  /**
   * 与管家直接对话 / 下达纠偏与整理指令（如「完结掉 agent-dock 以外的事项」）：
   * 走真实 ACP 管家会话，完整产出思考、工具与结构化建议卡，绝不静默直接完结。
   */
  async chat(message: string): Promise<WorkstreamsSnapshot> {
    const clean = message.trim().slice(0, 2000);
    if (!clean) throw new RuntimeError('EMPTY_STEWARD_MESSAGE', '指令内容不能为空', 400);
    const state = this.readState();
    if (!state.enabled) {
      throw new RuntimeError('STEWARD_DISABLED', '看板管家当前处于关闭状态，请先确认开启后再发送指令', 409);
    }
    if (this.syncing) {
      throw new RuntimeError('STEWARD_BUSY', '看板管家正在执行上一轮，请稍候或先点击停止', 409);
    }

    this.syncing = true;
    this.currentTrigger = 'chat';
    this.abortRequested = false;
    this.changed();
    try {
      // 先刷新一次确定性工作流快照，确保管家拿到最新双源事实。
      await this.reconcileDeterministic(this.readState());
      const liveState = this.readState();
      if (this.deps.acp && !this.abortRequested) {
        const session = await this.ensureStewardSession(liveState);
        const contextPrompt = this.buildChatContextPrompt(clean);
        const turn = await this.deps.acp.sendTurn(session.id, clean, contextPrompt);
        if (!this.abortRequested && turn.text) {
          this.applyDirective(parseStewardDirective(turn.text));
        }
        const updated = this.readState();
        updated.rounds += 1;
        updated.callsToday += 1;
        updated.lastSyncAt = now();
        if (turn.status === 'failed' && turn.error) updated.lastError = turn.error;
        else delete updated.lastError;
        this.writeState(updated);
      } else {
        // 无 ACP 适配器的纯测试环境回退：记为持久偏好并写日志。
        this.deps.store.addPref(clean.slice(0, 400));
        this.log({ action: 'correction', summary: `「${shortTitle(clean, 80)}」已写入持久偏好。`, actor: 'user' });
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const latest = this.readState();
      latest.lastError = msg;
      this.writeState(latest);
      throw error;
    } finally {
      this.syncing = false;
      this.currentTrigger = undefined;
      this.changed();
    }
    return this.snapshotWithModel();
  }

  private async ensureStewardSession(state: PersistedStewardState): Promise<Session> {
    if (!this.deps.acp) {
      throw new RuntimeError('STEWARD_ACP_UNAVAILABLE', '当前环境未挂载 ACP 运行时，无法启动管家会话', 503);
    }
    if (state.sessionId) {
      const existing = await this.deps.acp.getSession(state.sessionId).catch(() => undefined);
      if (existing && !existing.archivedAt && (!state.agentId || existing.agentId === state.agentId)) {
        return existing;
      }
    }
    const agents = await this.deps.acp.listAgents();
    const chosen = (state.agentId ? agents.find(item => item.id === state.agentId) : undefined) ?? agents[0];
    if (!chosen) {
      throw new RuntimeError('STEWARD_NO_AGENT', '未找到可用的 Agent，请先在设置中启用至少一个 Agent', 409);
    }
    const knownModelIds = await this.getKnownModelIdSet(chosen.id);
    if (this.sanitizePersistedModel(state, agents, knownModelIds)) {
      this.writeState(state);
    }
    const chosenDefaultModel = sanitizeStewardModel(chosen.model, agents, knownModelIds);
    const session = await this.deps.acp.startSession({
      agentId: chosen.id,
      cwd: this.deps.defaultCwd ?? process.cwd(),
      ...(state.model ? { model: state.model } : chosenDefaultModel ? { model: chosenDefaultModel } : {}),
      ...(state.reasoningEffort ? { reasoningEffort: state.reasoningEffort } : {}),
      systemPrompt: buildStewardSystemPrompt(),
      source: STEWARD_SESSION_SOURCE,
      sourceId: `board-steward:gen-${state.generation}`,
      title: `看板管家 · Gen ${state.generation}`
    });
    state.sessionId = session.id;
    state.agentId = chosen.id;
    if (!state.ancestorSessionIds.includes(session.id)) {
      state.ancestorSessionIds = [...state.ancestorSessionIds, session.id].slice(-20);
    }
    this.writeState(state);
    this.changed();
    return session;
  }

  private async runSync(trigger: 'event' | 'periodic' | 'manual') {
    const state = this.readState();
    const { considered, fingerprint } = await this.reconcileDeterministic(state);
    if (this.abortRequested) return;

    const refreshed = this.readState();
    const openWorkstreams = this.deps.store.listWorkstreams().filter(ws => ws.status === 'open');
    let acpRan = false;

    // 仅在手动梳理或结构事实发生变化时触发真实 ACP 管家推理轮次，杜绝空转烧 Token。
    if (
      this.deps.acp
      && openWorkstreams.length > 0
      && refreshed.callsToday < DAILY_BUDGET
      && (trigger === 'manual' || fingerprint !== this.lastAcpFingerprint)
    ) {
      try {
        const session = await this.ensureStewardSession(refreshed);
        if (this.abortRequested) return;
        const displayPrompt = trigger === 'manual'
          ? `手动梳理 ${openWorkstreams.length} 个进行中事项`
          : `自动追踪增量梳理（${openWorkstreams.length} 个进行中事项）`;
        const agentPrompt = this.buildSyncPrompt(trigger, openWorkstreams);
        const turn = await this.deps.acp.sendTurn(session.id, displayPrompt, agentPrompt);
        acpRan = true;
        if (!this.abortRequested) {
          if (turn.text) this.applyDirective(parseStewardDirective(turn.text));
          this.lastAcpFingerprint = fingerprint;
          if (turn.status === 'failed' && turn.error) refreshed.lastError = turn.error;
          else delete refreshed.lastError;
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        refreshed.lastError = msg;
        this.deps.log?.warn(`看板管家 ACP 轮次异常，保留确定性规则结果：${msg}`);
      }
    }

    const latest = this.readState();
    latest.rounds += 1;
    latest.tokens += considered * 40 + (acpRan ? 400 : 120);
    if (acpRan) latest.callsToday += 1;
    latest.lastSyncAt = now();
    if (refreshed.lastError) latest.lastError = refreshed.lastError;
    else delete latest.lastError;
    this.writeState(latest);

    if (latest.rounds >= MAX_ROUNDS || this.contextPercent(latest) >= REGEN_CONTEXT_PERCENT) {
      await this.regenerate('auto');
    }
  }

  private buildPromptWorkstreamFacts(ws: WorkstreamView) {
    const unmergedDeliverable = ws.deliverables.find(d => d.unmerged);
    const activeTaskCount = ws.tasks.filter(t => t.state === 'running' || t.state === 'review' || t.state === 'needs_user').length;
    const activeSessionCount = ws.sessions.filter(s =>
      s.state === 'starting' || s.state === 'thinking' || s.state === 'running_tool' || s.state === 'interrupting' || s.state === 'waiting_for_permission'
    ).length;
    const archivableSessionCount = this.archivableSessionsOf(ws).length;
    const inactiveMs = Date.now() - Date.parse(ws.lastActivityAt);
    const inactiveHours = Number.isFinite(inactiveMs) ? Math.max(0, Math.round(inactiveMs / 3_600_000)) : 0;
    return {
      id: ws.id,
      title: ws.title,
      status: ws.status,
      ball: ws.ball,
      stage: ws.stage,
      cwd: ws.cwd ?? '',
      branch: ws.branch ?? '',
      unmerged: Boolean(unmergedDeliverable),
      aheadCount: unmergedDeliverable?.aheadCount ?? 0,
      activeTaskCount,
      activeSessionCount,
      archivableSessionCount,
      lastActivityAt: ws.lastActivityAt,
      inactiveHours,
      tasks: ws.tasks.map(t => ({ id: t.id, title: t.title, state: t.state, outcome: t.outcome ?? '' })),
      sessions: ws.sessions.map(s => ({ id: s.id, title: s.title, state: s.state, cwd: s.cwd })),
      pendingCards: ws.pendingCards.map(c => c.title)
    };
  }

  private buildSyncPrompt(trigger: string, openWorkstreams: WorkstreamRecord[]): string {
    const snap = this.snapshot();
    const prefs = snap.prefs.slice(0, 15).map(pref => pref.text);
    const pendingProposedIds = new Set(
      snap.proposals
        .filter(item => item.status === 'pending' && item.kind === 'close_workstreams')
        .flatMap(item => item.workstreamIds ?? [])
    );
    const items = openWorkstreams.slice(0, 25).map(ws => {
      const view = snap.workstreams.find(item => item.id === ws.id);
      return view ? this.buildPromptWorkstreamFacts(view) : {
        id: ws.id,
        title: ws.title,
        status: ws.status,
        ball: ws.ball,
        stage: ws.stage,
        cwd: ws.cwd ?? '',
        branch: ws.branch ?? '',
        unmerged: ws.deliverables.some(d => d.unmerged),
        lastActivityAt: ws.lastActivityAt
      };
    });
    return [
      `请基于以下最新双源快照执行一次看板梳理（触发源：${trigger}）。`,
      '1) 简要列出你发现的关键进展、阻塞或需关注事项；',
      '2) 若需优化人话进展或下一步建议，请输出 ```json steward-update 代码块；无需修改的事项可省略。',
      '3) 若发现 `ball === "ready_to_close"` 且无未合入分支、也尚未在 `已有待确认完结提案的事项ID` 中的可收尾事项（或符合用户持久偏好的收尾目标），请主动放入 `proposals`（`kind: "close_workstreams"`）等待用户一键确认执行，严禁静默自行完结。',
      '',
      '当前快照（JSON）：',
      JSON.stringify({ 持久偏好: prefs, 已有待确认完结提案的事项ID: [...pendingProposedIds], 进行中事项: items }, null, 2)
    ].join('\n');
  }

  private buildChatContextPrompt(userMessage: string): string {
    const snap = this.snapshot();
    const prefs = snap.prefs.slice(0, 15).map(pref => pref.text);
    const items = snap.workstreams.slice(0, 35).map(ws => this.buildPromptWorkstreamFacts(ws));
    return [
      `用户对看板管家下达指令：「${userMessage}」`,
      '',
      '请先向用户说明你的筛选逻辑、逐项核查结果（明确指出每个候选事项的未合入分支/进行中任务/静置时长风险）与匹配到的具体事项/会话；',
      '如果用户要求完结、批量收尾、重开、改名或归档会话，请务必在 ```json steward-update 代码块的 `proposals` 字段中给出精确的 `workstreamIds`（只包含符合条件的未完结事项）或 `sessionIds`，由用户在管家抽屉或「待拍板」一键勾选确认后由服务端自动执行（严禁声称已直接关闭）。',
      '如果用户明确要求顺手归档/清理关联普通会话，可在提案中设置 `"archiveLinkedSessions": true`。',
      '如果用户的指令包含长期整理规则，也可写入 `preferences`。',
      '',
      '当前事项与偏好快照（JSON）：',
      JSON.stringify({ 持久偏好: prefs, 全部事项: items }, null, 2)
    ].join('\n');
  }

  private applyDirective(directive: ParsedStewardDirective) {
    const store = this.deps.store;
    for (const item of directive.workstreams) {
      const ws = store.getWorkstream(item.id);
      if (!ws || ws.status !== 'open') continue;
      const userTurn = ws.ball === 'user_decision' || ws.ball === 'user_review_merge' || ws.ball === 'blocked' || ws.ball === 'ready_to_close';
      const next: WorkstreamRecord = {
        ...ws,
        ...(item.progress ? { progress: item.progress } : {}),
        ...(item.next && userTurn ? { nextAction: item.next } : {})
      };
      if (next.progress === ws.progress && next.nextAction === ws.nextAction) continue;
      store.saveWorkstream(next);
    }

    const existingPending = store.listProposals(50).filter(item => item.status === 'pending');
    for (const proposal of directive.proposals) {
      // 过滤有效 ID，避免空提案或把已完结事项重复塞进完结提案
      const dedupedWsIds = proposal.workstreamIds ? [...new Set(proposal.workstreamIds)] : undefined;
      const validWsIds = dedupedWsIds?.filter(id => {
        const ws = store.getWorkstream(id);
        if (!ws) return false;
        if (proposal.kind === 'close_workstreams') return ws.status === 'open';
        if (proposal.kind === 'reopen_workstreams') return ws.status === 'done';
        return ws.status !== 'dismissed';
      });
      const validSessionIds = proposal.sessionIds ? [...new Set(proposal.sessionIds.filter(Boolean))] : undefined;
      if (
        (proposal.kind === 'close_workstreams' || proposal.kind === 'reopen_workstreams' || proposal.kind === 'rename_workstream')
        && (!validWsIds || validWsIds.length === 0)
      ) {
        continue;
      }
      if (proposal.kind === 'archive_sessions' && (!validSessionIds || validSessionIds.length === 0)) continue;

      // 去重：同类型且完全相同目标集合的 pending 提案不重复堆叠
      const targetKey = `${proposal.kind}:${[...(validWsIds ?? [])].sort().join(',')}:${[...(validSessionIds ?? [])].sort().join(',')}`;
      const alreadyPending = existingPending.some(item =>
        `${item.kind}:${[...(item.workstreamIds ?? [])].sort().join(',')}:${[...(item.sessionIds ?? [])].sort().join(',')}` === targetKey
      );
      if (alreadyPending) continue;

      const added = store.addProposal({
        kind: proposal.kind,
        summary: proposal.summary,
        ...(proposal.reason ? { reason: proposal.reason } : {}),
        ...(validWsIds?.length ? { workstreamIds: validWsIds } : {}),
        ...(validSessionIds?.length ? { sessionIds: validSessionIds } : {}),
        ...(proposal.targetTitle ? { targetTitle: proposal.targetTitle } : {}),
        ...(proposal.archiveLinkedSessions ? { archiveLinkedSessions: true } : {})
      });
      existingPending.push(added);
      this.log({
        action: 'propose_action',
        summary: `提出待确认建议：「${proposal.summary}」`,
        actor: 'steward'
      });
    }

    const existingPrefs = new Set(store.listPrefs().map(p => p.text));
    for (const prefText of directive.preferences) {
      if (existingPrefs.has(prefText)) continue;
      store.addPref(prefText);
      existingPrefs.add(prefText);
      this.log({ action: 'correction', summary: `「${prefText}」已写入持久偏好，换代后继续遵守。`, actor: 'steward' });
    }
  }

  /**
   * 确定性双源归并与状态重算（0 Token）：
   * 同步覆盖 AssistantTask（主会话便签）与普通 Session（当 includeRegularSessions=true）。
   */
  private async reconcileDeterministic(state: PersistedStewardState): Promise<{ considered: number; fingerprint: string }> {
    const store = this.deps.store;
    const mainId = this.deps.mainSessionId();
    const tasks = this.deps.listTasks()
      .filter(task => !task.archivedAt && !(task.plan && task.state === 'review'))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const taskById = new Map(tasks.map(task => [task.id, task]));
    const taskBoundSessionIds = new Set(tasks.map(task => task.sessionId).filter((id): id is string => Boolean(id)));

    const allSessions = this.deps.listSessions ? await this.deps.listSessions() : [];
    this.cachedSessions = new Map(allSessions.map(session => [session.id, session]));

    // 解耦主会话：当 includeRegularSessions=true 时纳管普通非归档会话，严格过滤管家会话与已被便签绑定的重复会话。
    const regularSessions = state.includeRegularSessions
      ? allSessions
          .filter(session =>
            !session.archivedAt
            && !isStewardSession(session)
            && session.source !== 'assistant-main'
            && session.id !== mainId
            && !taskBoundSessionIds.has(session.id)
          )
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      : [];

    const ignoredTasks = new Set(store.getJson<string[]>(IGNORED_KEY, []));
    const ignoredSessions = new Set(store.getJson<string[]>(IGNORED_SESSIONS_KEY, []));
    const rejected = new Set(store.getJson<string[]>(REJECTED_KEY, []));
    const gitCache = new Map<string, Promise<GitInfo | undefined>>();
    const probe = (cwd?: string) => {
      if (!cwd) return Promise.resolve(undefined);
      let pending = gitCache.get(cwd);
      if (!pending) { pending = this.git(cwd).catch(() => undefined); gitCache.set(cwd, pending); }
      return pending;
    };

    const matchWorkstream = (
      entityId: string,
      title: string,
      groupKey: string | undefined
    ): WorkstreamRecord | undefined => {
      const open = store.listWorkstreams().filter(ws => ws.status === 'open');
      let target = groupKey ? open.find(ws => ws.groupKey === groupKey && !rejected.has(`${entityId}->${ws.id}`)) : undefined;
      if (target) return target;
      let best: { ws: WorkstreamRecord; score: number } | undefined;
      for (const ws of open) {
        if (rejected.has(`${entityId}->${ws.id}`)) continue;
        if (groupKey && ws.groupKey && ws.groupKey !== groupKey) continue;
        const wsLinks = store.listLinks(ws.id);
        const candidateTitles = [
          ws.title,
          ...wsLinks
            .map(link => {
              if (link.entityKind === 'task') {
                const t = taskById.get(link.entityId);
                return t ? taskTitle(t) : undefined;
              }
              if (link.entityKind === 'session') {
                const s = this.cachedSessions.get(link.entityId);
                return s ? sessionTitle(s) : undefined;
              }
              return undefined;
            })
            .filter((value): value is string => Boolean(value))
        ];
        const score = Math.max(...candidateTitles.map(candidate => similarity(title, candidate)));
        if (score >= SIMILARITY_THRESHOLD && (!best || score > best.score)) best = { ws, score };
      }
      return best?.ws;
    };

    let considered = 0;

    // 1A. 归并新侧边便签（AssistantTask）
    const linkedTaskIds = new Set(store.listLinks().filter(link => link.entityKind === 'task').map(link => link.entityId));
    for (const task of tasks) {
      if (linkedTaskIds.has(task.id) || ignoredTasks.has(task.id)) continue;
      considered += 1;
      const git = (!task.nodeId || task.nodeId === LOCAL_NODE_ID) ? await probe(task.cwd) : undefined;
      const rawTitle = `${task.title} ${task.stageTitle ?? ''}`;
      if (this.shouldDeferTitle(rawTitle, task.state === 'closed', task.createdAt, git)) continue;
      if (this.isEphemeralTitle(rawTitle, task.state === 'closed', git)) {
        ignoredTasks.add(task.id);
        this.log({
          action: 'ignore_ephemeral',
          summary: `「${shortTitle(taskTitle(task), 40)}」是一次性问答，没有建事项。`,
          actor: 'steward',
          diff: { type: 'ignore', taskId: task.id, entityKind: 'task', title: taskTitle(task) }
        });
        continue;
      }
      const groupKey = git && git.branch !== git.defaultBranch ? `branch:${git.repoRoot}#${git.branch}` : undefined;
      let target = matchWorkstream(task.id, taskTitle(task), groupKey);
      if (!target) {
        target = store.createWorkstream({
          title: shortTitle(taskTitle(task)),
          ...(groupKey ? { groupKey } : {}),
          ...(task.cwd ? { cwd: task.cwd } : {}),
          ...(git && git.branch !== git.defaultBranch ? { branch: git.branch } : {}),
          lastActivityAt: task.updatedAt
        });
        this.log({
          action: 'create',
          workstreamId: target.id,
          summary: `从便签「${shortTitle(taskTitle(task), 40)}」建立新事项。`,
          actor: 'steward',
          diff: { type: 'create', workstreamId: target.id }
        });
      } else {
        this.log({
          action: 'link_task',
          workstreamId: target.id,
          summary: `把便签「${shortTitle(taskTitle(task), 40)}」归入此事项。`,
          actor: 'steward',
          diff: { type: 'link', workstreamId: target.id, entityKind: 'task', entityId: task.id }
        });
      }
      store.addLink({ workstreamId: target.id, entityKind: 'task', entityId: task.id, role: 'primary', linkedBy: 'steward' });
      linkedTaskIds.add(task.id);
    }
    store.setJson(IGNORED_KEY, [...ignoredTasks].slice(-2_000));

    // 1B. 归并普通会话（解耦主会话模式，受 includeRegularSessions 可逆开关控制）
    if (state.includeRegularSessions) {
      const linkedSessionIds = new Set(store.listLinks().filter(link => link.entityKind === 'session').map(link => link.entityId));
      for (const session of regularSessions) {
        if (linkedSessionIds.has(session.id) || ignoredSessions.has(session.id)) continue;
        considered += 1;
        const git = (!session.nodeId || session.nodeId === LOCAL_NODE_ID) ? await probe(session.cwd) : undefined;
        const title = sessionTitle(session);
        const closedLike = session.state === 'completed' || session.state === 'idle' || session.state === 'stopped';
        if (this.shouldDeferTitle(title, closedLike, session.createdAt, git)) continue;
        if (this.isEphemeralTitle(title, closedLike, git)) {
          ignoredSessions.add(session.id);
          this.log({
            action: 'ignore_ephemeral',
            summary: `普通会话「${shortTitle(title, 40)}」是一次性问答，没有建事项。`,
            actor: 'steward',
            diff: { type: 'ignore', taskId: session.id, entityKind: 'session', title }
          });
          continue;
        }
        const groupKey = git && git.branch !== git.defaultBranch ? `branch:${git.repoRoot}#${git.branch}` : undefined;
        let target = matchWorkstream(session.id, title, groupKey);
        if (!target) {
          target = store.createWorkstream({
            title: shortTitle(title),
            ...(groupKey ? { groupKey } : {}),
            ...(session.cwd ? { cwd: session.cwd } : {}),
            ...(git && git.branch !== git.defaultBranch ? { branch: git.branch } : {}),
            lastActivityAt: session.lastMessageAt ?? session.updatedAt
          });
          this.log({
            action: 'create',
            workstreamId: target.id,
            summary: `从普通会话「${shortTitle(title, 40)}」建立新事项。`,
            actor: 'steward',
            diff: { type: 'create', workstreamId: target.id }
          });
        } else {
          this.log({
            action: 'link_session',
            workstreamId: target.id,
            summary: `把普通会话「${shortTitle(title, 40)}」归入此事项。`,
            actor: 'steward',
            diff: { type: 'link', workstreamId: target.id, entityKind: 'session', entityId: session.id }
          });
        }
        store.addLink({ workstreamId: target.id, entityKind: 'session', entityId: session.id, role: 'primary', linkedBy: 'steward' });
        linkedSessionIds.add(session.id);
      }
      store.setJson(IGNORED_SESSIONS_KEY, [...ignoredSessions].slice(-2_000));
    }

    // 2. 重算每个事项的球权 / 动态阶段 / 交付物 / 直连卡片（融合任务与普通会话；严格排除管家自身提案卡防止循环标记）
    const cards = mainId
      ? (await this.deps.pendingCards(mainId).catch(() => [])).filter(card => !isStewardProposalCard(card))
      : [];
    const cardTitles = store.getJson<Record<string, string>>(CARD_TITLES_KEY, {});
    const fingerprintParts: string[] = [];

    for (const ws of store.listWorkstreams().filter(item => item.status === 'open')) {
      const links = store.listLinks(ws.id);
      const wsTasks = links
        .filter(link => link.entityKind === 'task')
        .map(link => taskById.get(link.entityId))
        .filter((task): task is AssistantTask => Boolean(task));
      const wsTaskSessionIds = new Set(wsTasks.map(task => task.sessionId).filter((id): id is string => Boolean(id)));
      const wsSessions = links
        .filter(link => link.entityKind === 'session')
        .map(link => this.cachedSessions.get(link.entityId))
        .filter((session): session is StewardSessionRecord => session !== undefined && !session.archivedAt && !isStewardSession(session) && !wsTaskSessionIds.has(session.id));

      const isRemoteNode = (nodeId?: string) => Boolean(nodeId && nodeId !== LOCAL_NODE_ID);
      const localCwdSource = wsTasks.find(task => task.cwd && !isRemoteNode(task.nodeId))?.cwd
        ?? wsSessions.find(s => s.cwd && !isRemoteNode(s.nodeId))?.cwd
        ?? (wsTasks.every(t => !isRemoteNode(t.nodeId)) && wsSessions.every(s => !isRemoteNode(s.nodeId)) ? ws.cwd : undefined);
      const cwdSource = localCwdSource;
      const git = cwdSource ? await probe(cwdSource) : undefined;
      const onBranch = Boolean(git && git.branch !== git.defaultBranch);
      const unmerged = Boolean(onBranch && git && git.ahead > 0);
      const taskIds = new Set(wsTasks.map(task => task.id));
      const titles = [ws.title, ...wsTasks.map(taskTitle), ...wsSessions.map(sessionTitle)];
      const linkedCards = cards.filter(card => {
        const text = `${card.title}\n${JSON.stringify(card.spec)}`;
        if ((text.match(/atask_[\w-]{6,}/g) ?? []).some(id => taskIds.has(id))) return true;
        return titles.some(title => cardMatches(card.title, title, CARD_SIMILARITY_THRESHOLD));
      });

      const runningTasks = wsTasks.filter(task => task.state === 'running');
      const reviewTasks = wsTasks.filter(task => task.state === 'review');
      const blockedTasks = wsTasks.filter(task => stoppedReason(task));
      const needsUserTasks = wsTasks.filter(task => task.state === 'needs_user' && !stoppedReason(task));
      const acceptedTasks = wsTasks.filter(task => task.state === 'closed' && task.outcome === 'accepted');

      const runningSessions = wsSessions.filter(isSessionRunning);
      const blockedSessions = wsSessions.filter(session => Boolean(sessionBlockedReason(session)));
      const needsUserSessions = wsSessions.filter(isSessionNeedsUser);

      const trail = onBranch ? ['方案对齐', '执行', '验收', `合入 ${git!.defaultBranch}`] : ['方案对齐', '执行', '验收', '收尾'];

      let ball: WorkstreamBall;
      let stageIndex: number;
      let nextAction = '';
      if (blockedTasks.length) {
        ball = 'blocked';
        stageIndex = 1;
        nextAction = `「${shortTitle(taskTitle(blockedTasks[0]!), 30)}」${stoppedReason(blockedTasks[0]!)}，去看看原因`;
      } else if (blockedSessions.length) {
        ball = 'blocked';
        stageIndex = 1;
        nextAction = `会话「${shortTitle(sessionTitle(blockedSessions[0]!), 30)}」${sessionBlockedReason(blockedSessions[0]!)}，去看看原因`;
      } else if (linkedCards.length) {
        ball = 'user_decision';
        stageIndex = (runningTasks.length || runningSessions.length) ? 1 : 2;
        nextAction = `答复「${shortTitle(linkedCards[0]!.title, 30)}」`;
      } else if (needsUserTasks.length) {
        ball = 'user_decision';
        stageIndex = 1;
        nextAction = needsUserTasks[0]!.lastStopReason === 'user_stopped'
          ? `你停下了「${shortTitle(taskTitle(needsUserTasks[0]!), 30)}」，决定是否继续`
          : `处理「${shortTitle(taskTitle(needsUserTasks[0]!), 30)}」的提问`;
      } else if (needsUserSessions.length) {
        ball = 'user_decision';
        stageIndex = 1;
        nextAction = needsUserSessions[0]!.state === 'waiting_for_permission'
          ? `处理会话「${shortTitle(sessionTitle(needsUserSessions[0]!), 30)}」的权限审批`
          : `你停下了会话「${shortTitle(sessionTitle(needsUserSessions[0]!), 30)}」，决定是否继续`;
      } else if (reviewTasks.length) {
        ball = 'user_review_merge';
        stageIndex = 2;
        nextAction = `验收「${shortTitle(taskTitle(reviewTasks[0]!), 30)}」`;
      } else if (runningTasks.length || runningSessions.length) {
        ball = 'ai_working';
        stageIndex = 1;
      } else if (unmerged) {
        ball = 'user_review_merge';
        stageIndex = 3;
        nextAction = `确认无误后把 ${git!.branch} 合入 ${git!.defaultBranch}`;
      } else {
        ball = 'ready_to_close';
        stageIndex = trail.length;
        nextAction = '确认没有遗留，就可以完结';
      }

      const stage = stageIndex >= trail.length ? '建议完结' : ball === 'blocked' ? '执行受阻' : linkedCards.length ? '等你拍板' : trail[stageIndex]!;
      const activityCandidates: Array<{ title: string; running: boolean; closed: boolean; at: string }> = [
        ...wsTasks.map(task => ({ title: taskTitle(task), running: task.state === 'running', closed: task.state === 'closed', at: task.updatedAt })),
        ...wsSessions.map(session => ({
          title: sessionTitle(session),
          running: isSessionRunning(session),
          closed: session.state === 'completed' || session.state === 'idle' || session.state === 'stopped',
          at: session.lastMessageAt ?? session.updatedAt
        }))
      ].sort((a, b) => b.at.localeCompare(a.at));
      const latest = activityCandidates[0];
      const lastActivityAt = latest?.at ?? ws.lastActivityAt;

      const totalRunning = runningTasks.length + runningSessions.length;
      const counts = [
        totalRunning ? `${totalRunning} 个进行中` : '',
        reviewTasks.length ? `${reviewTasks.length} 个待验收` : '',
        acceptedTasks.length ? `${acceptedTasks.length} 个已验收` : '',
        wsSessions.length ? `${wsSessions.length} 个普通会话` : ''
      ].filter(Boolean).join('，');
      const deterministicProgress = latest
        ? `${latest.running ? '正在推进' : latest.closed ? '最近完成' : '最近更新'}「${shortTitle(latest.title, 36)}」${counts ? `；${counts}` : ''}${unmerged ? `；${git!.branch} 还有 ${git!.ahead} 个提交未合入 ${git!.defaultBranch}` : ''}。`
        : ws.progress;

      const deliverables: WorkstreamDeliverable[] = onBranch
        ? [{
            kind: 'branch',
            label: git!.branch,
            meta: unmerged ? `+${git!.ahead} · 未合入 ${git!.defaultBranch}` : `已合入 ${git!.defaultBranch}`,
            unmerged,
            aheadCount: git!.ahead,
            ...(cwdSource ? { path: cwdSource } : {})
          }]
        : [];
      const userTurn = ball === 'user_decision' || ball === 'user_review_merge' || ball === 'blocked';
      const stalledSince = userTurn && Date.now() - Date.parse(lastActivityAt) > STALL_MS ? lastActivityAt : undefined;

      fingerprintParts.push(JSON.stringify([
        ws.id,
        ball,
        stageIndex,
        wsTasks.map(task => `${task.id}:${task.state}:${task.updatedAt}`),
        wsSessions.map(session => `${session.id}:${session.state}:${session.lastMessageAt ?? session.updatedAt}`),
        linkedCards.map(card => card.instanceId)
      ]));

      const next: WorkstreamRecord = {
        ...ws,
        ball,
        stage,
        stageTrail: trail,
        stageIndex,
        progress: deterministicProgress,
        nextAction,
        deliverables,
        cardIds: linkedCards.map(card => {
          cardTitles[`${card.pluginId}:${card.instanceId}`] = card.title;
          return `${card.pluginId}:${card.instanceId}`;
        }),
        completionProposed: ball === 'ready_to_close',
        lastActivityAt,
        ...(onBranch ? { branch: git!.branch } : {})
      };
      if (stalledSince) next.stalledSince = stalledSince;
      else delete next.stalledSince;

      const before = pick(ws, TRACKED_FIELDS);
      const after = pick(next, TRACKED_FIELDS);
      if (JSON.stringify(before) === JSON.stringify(after) && ws.lastActivityAt === lastActivityAt) continue;
      store.saveWorkstream(next);
      const milestone = ws.ball !== ball || ws.stageIndex !== stageIndex
        || (!ws.completionProposed && next.completionProposed)
        || (unmerged && !ws.deliverables.some(item => item.unmerged));
      if (milestone) {
        const summary = next.completionProposed && !ws.completionProposed
          ? '关联便签与会话都已结束，提议完结——完结要等你确认。'
          : unmerged && !ws.deliverables.some(item => item.unmerged)
            ? `发现 ${git!.branch} 还有 ${git!.ahead} 个提交未合入 ${git!.defaultBranch}。`
            : `阶段更新为「${stage}」${userTurn ? '，球在你这边' : ''}。`;
        this.log({
          action: next.completionProposed && !ws.completionProposed ? 'propose_complete' : 'update',
          workstreamId: ws.id,
          summary,
          actor: 'steward',
          diff: { type: 'fields', workstreamId: ws.id, before, after }
        });
      }
    }

    store.setJson(CARD_TITLES_KEY, Object.fromEntries(Object.entries(cardTitles).slice(-300)));
    this.reconcilePendingProposals();
    return { considered, fingerprint: fingerprintParts.join('|') };
  }

  private contextPercent(state: PersistedStewardState) {
    return Math.min(100, Math.round((state.tokens / CONTEXT_TOKEN_BUDGET) * 100));
  }

  /** 静默换代：归档旧代管家 ACP 会话，新代从 SQLite 真源重载事项清单与纠偏偏好，零失忆。 */
  async regenerate(reason: 'auto' | 'manual' = 'manual'): Promise<WorkstreamsSnapshot> {
    const state = this.readState();
    const open = this.deps.store.listWorkstreams().filter(ws => ws.status === 'open').length;
    const prefs = this.deps.store.listPrefs().length;
    const from = state.generation;
    const oldSessionId = state.sessionId;
    if (oldSessionId) {
      if (!state.ancestorSessionIds.includes(oldSessionId)) state.ancestorSessionIds.push(oldSessionId);
      delete state.sessionId;
      await this.deps.acp?.archiveSession(oldSessionId).catch(() => undefined);
    }
    state.generation += 1;
    state.rounds = 0;
    state.tokens = open * 60 + prefs * 30;
    this.writeState(state);
    this.lastAcpFingerprint = '';
    this.log({
      generation: state.generation,
      action: 'regenerate',
      summary: `Gen ${from} → Gen ${state.generation}${reason === 'auto' ? '（上下文达到阈值）' : ''}：已归档旧代管家会话并从 SQLite 重载 ${open} 个事项与 ${prefs} 条偏好。`,
      actor: reason === 'manual' ? 'user' : 'steward'
    });
    this.changed();
    return this.snapshotWithModel();
  }

  setMode(mode: StewardTriggerMode) {
    const state = this.readState();
    state.mode = mode;
    if (mode === 'manual_only') state.autoTrack = false;
    this.writeState(state);
    this.syncTimers();
    this.changed();
    return this.snapshot();
  }

  addPreference(text: string) {
    const clean = text.trim().slice(0, 400);
    if (!clean) throw new RuntimeError('EMPTY_STEWARD_PREFERENCE', '纠偏内容不能为空', 400);
    const pref = this.deps.store.addPref(clean);
    this.log({ action: 'correction', summary: `「${clean}」已写入持久偏好，换代后继续遵守。`, actor: 'user' });
    this.lastAcpFingerprint = '';
    this.changed();
    this.notifyActivity(true);
    return pref;
  }

  deletePreference(id: string) {
    if (!this.deps.store.deletePref(id)) throw new RuntimeError('STEWARD_PREFERENCE_NOT_FOUND', '偏好不存在', 404);
    this.changed();
    return this.snapshot();
  }

  private archivableSessionsOf(ws: Pick<WorkstreamView, 'sessions'>): string[] {
    const mainId = this.deps.mainSessionId();
    return ws.sessions
      .filter(s => {
        if (s.id === mainId || isStewardSession(s) || s.source === 'assistant-main') return false;
        const live = this.cachedSessions.get(s.id);
        if (live?.archivedAt) return false;
        const state = live?.state ?? s.state;
        if (state === 'starting' || state === 'thinking' || state === 'running_tool' || state === 'interrupting' || state === 'waiting_for_permission') {
          return false;
        }
        return true;
      })
      .map(s => s.id);
  }

  /** 若待确认提案的所有目标事项都已在别处完结/失效，自动将其标记收起，避免三端残留脏卡片。 */
  private reconcilePendingProposals(): boolean {
    const store = this.deps.store;
    let changed = false;
    for (const proposal of store.listProposals(50)) {
      if (proposal.status !== 'pending') continue;
      if (proposal.kind === 'close_workstreams') {
        const remainingOpen = (proposal.workstreamIds ?? []).filter(id => store.getWorkstream(id)?.status === 'open');
        if (remainingOpen.length === 0) {
          store.resolveProposal(proposal.id, 'dismissed');
          changed = true;
        }
      } else if (proposal.kind === 'reopen_workstreams') {
        const remainingDone = (proposal.workstreamIds ?? []).filter(id => store.getWorkstream(id)?.status === 'done');
        if (remainingDone.length === 0) {
          store.resolveProposal(proposal.id, 'dismissed');
          changed = true;
        }
      }
    }
    return changed;
  }

  private enrichProposal(proposal: StewardActionProposal, workstreamsById: ReadonlyMap<string, WorkstreamView>): StewardActionProposal {
    const rawIds = proposal.workstreamIds ?? [];
    const items: StewardProposalWorkstreamItem[] = [];
    for (const id of rawIds) {
      const ws = workstreamsById.get(id);
      if (!ws) continue;
      // 对 pending 的 close_workstreams，仅展示当前仍 open 的可操作目标（避免已被手工关闭的事项继续出现在勾选清单里）
      if (proposal.status === 'pending' && proposal.kind === 'close_workstreams' && ws.status !== 'open') continue;
      const unmergedDeliverable = ws.deliverables.find(d => d.unmerged);
      const activeTaskCount = ws.tasks.filter(t => t.state === 'running' || t.state === 'review' || t.state === 'needs_user').length;
      const activeSessionCount = ws.sessions.filter(s =>
        s.state === 'starting' || s.state === 'thinking' || s.state === 'running_tool' || s.state === 'interrupting' || s.state === 'waiting_for_permission'
      ).length;
      const archivableSessionIds = this.archivableSessionsOf(ws);
      const inactiveMs = Date.now() - Date.parse(ws.lastActivityAt);
      const inactiveHours = Number.isFinite(inactiveMs) ? Math.max(0, Math.round(inactiveMs / 3_600_000)) : 0;
      const riskReasons: string[] = [];
      if (unmergedDeliverable) {
        riskReasons.push(
          unmergedDeliverable.aheadCount
            ? `分支 ${unmergedDeliverable.label} 还有 ${unmergedDeliverable.aheadCount} 个提交未合入`
            : `分支 ${unmergedDeliverable.label} 尚未合入`
        );
      }
      if (activeTaskCount > 0) riskReasons.push(`${activeTaskCount} 个进行中/待处理便签`);
      if (activeSessionCount > 0) riskReasons.push(`${activeSessionCount} 个活跃会话`);
      items.push({
        id: ws.id,
        title: ws.title,
        status: ws.status,
        ball: ws.ball,
        stage: ws.stage,
        ...(ws.branch ? { branch: ws.branch } : {}),
        unmerged: Boolean(unmergedDeliverable),
        ...(unmergedDeliverable?.aheadCount !== undefined ? { aheadCount: unmergedDeliverable.aheadCount } : {}),
        activeTaskCount,
        activeSessionCount,
        archivableSessionIds,
        lastActivityAt: ws.lastActivityAt,
        inactiveHours,
        riskReasons
      });
    }

    let risk: 'low' | 'medium' | 'high' = 'low';
    if (proposal.kind === 'close_workstreams') {
      const hasHighRisk = items.some(item => item.unmerged || item.activeTaskCount > 0 || item.activeSessionCount > 0);
      if (hasHighRisk) risk = 'high';
      else if (items.length >= 3 || proposal.archiveLinkedSessions) risk = 'medium';
    } else if (proposal.kind === 'archive_sessions') {
      risk = 'medium';
    }

    return {
      ...proposal,
      risk,
      ...(items.length > 0 ? { items } : {})
    };
  }

  /** 供 DecisionInboxService 原生投影：返回全部实时补齐风险与逐项信息的 pending 管家提案。 */
  listPendingProposals(): StewardActionProposal[] {
    this.reconcilePendingProposals();
    return this.snapshot().proposals.filter(item => {
      if (item.status !== 'pending') return false;
      if (item.kind === 'close_workstreams' || item.kind === 'reopen_workstreams') {
        return (item.items?.length ?? 0) > 0;
      }
      return true;
    });
  }

  private async writeProposalReceipt(prompt: string, receiptText: string) {
    const sessionId = this.readState().sessionId;
    if (!sessionId || !this.deps.acp?.recordReceipt) return;
    await this.deps.acp.recordReceipt(sessionId, prompt, receiptText).catch(error => {
      this.deps.log?.warn(`写入管家执行回执失败：${error instanceof Error ? error.message : String(error)}`);
    });
  }

  async applyProposal(id: string, input: boolean | StewardApplyProposalInput = false): Promise<WorkstreamsSnapshot> {
    const opts: StewardApplyProposalInput = typeof input === 'boolean' ? { force: input } : (input ?? {});
    const force = opts.force === true;
    const proposal = this.deps.store.getProposal(id);
    if (!proposal) throw new RuntimeError('STEWARD_PROPOSAL_NOT_FOUND', '建议不存在', 404);
    if (proposal.status !== 'pending') return this.snapshotWithModel();

    if (this.deps.listSessions) {
      const sessions = await Promise.resolve(this.deps.listSessions()).catch(() => []);
      this.cachedSessions = new Map(sessions.map(session => [session.id, session]));
    }
    const snapBefore = this.snapshot();
    const viewById = new Map(snapBefore.workstreams.map(ws => [ws.id, ws]));

    const closedWorkstreamIds: string[] = [];
    const reopenedWorkstreamIds: string[] = [];
    const skippedWorkstreamIds: string[] = [];
    const archivedSessionIds: string[] = [];
    let auditLogId: string | undefined;

    if (proposal.kind === 'close_workstreams') {
      const allOpenIds = (proposal.workstreamIds ?? []).filter(wsId => this.deps.store.getWorkstream(wsId)?.status === 'open');
      const requestedSet = opts.workstreamIds ? new Set(opts.workstreamIds) : undefined;
      const targetIds = requestedSet ? allOpenIds.filter(wsId => requestedSet.has(wsId)) : allOpenIds;
      for (const wsId of allOpenIds) {
        if (!targetIds.includes(wsId)) skippedWorkstreamIds.push(wsId);
      }
      if (targetIds.length === 0) {
        throw new RuntimeError('STEWARD_PROPOSAL_EMPTY_SELECTION', '请至少保留 1 个未完结事项再确认执行', 400);
      }

      // 风险闸门：选中的事项若存在未合入分支，必须显式 force 放行。
      const unmergedTargets: Array<{ title: string; branch: string }> = [];
      for (const wsId of targetIds) {
        const ws = this.deps.store.getWorkstream(wsId)!;
        const unmerged = ws.deliverables.find(item => item.unmerged);
        if (unmerged) unmergedTargets.push({ title: ws.title, branch: unmerged.label });
      }
      if (unmergedTargets.length > 0 && !force) {
        const branches = unmergedTargets.map(item => `${item.title} (${item.branch})`).join('、');
        throw new RuntimeError('WORKSTREAM_UNMERGED_BRANCH', `以下事项仍有未合入分支：${branches}。确认忽略风险请再次提交并带上 force`, 409);
      }

      const diffs: Array<{ workstreamId: string; before: Partial<WorkstreamRecord>; after: Partial<WorkstreamRecord> }> = [];
      const closedTitles: string[] = [];
      const sessionsToArchive = new Set<string>();
      const shouldArchiveLinked = opts.archiveLinkedSessions ?? proposal.archiveLinkedSessions ?? false;

      for (const wsId of targetIds) {
        const ws = this.deps.store.getWorkstream(wsId);
        if (!ws || ws.status !== 'open') continue;
        const before = pick(ws, TRACKED_FIELDS);
        const next: WorkstreamRecord = {
          ...ws,
          status: 'done',
          ball: 'done',
          stage: '已完结',
          nextAction: '',
          completionProposed: false,
          closedAt: now(),
          closedBy: 'user'
        };
        delete next.stalledSince;
        this.deps.store.saveWorkstream(next);
        diffs.push({ workstreamId: ws.id, before, after: pick(next, TRACKED_FIELDS) });
        closedWorkstreamIds.push(ws.id);
        closedTitles.push(ws.title);
        if (shouldArchiveLinked) {
          const view = viewById.get(ws.id);
          if (view) {
            for (const sid of this.archivableSessionsOf(view)) sessionsToArchive.add(sid);
          }
        }
      }

      if (shouldArchiveLinked && this.deps.archiveSession && sessionsToArchive.size > 0) {
        for (const sid of sessionsToArchive) {
          try {
            await this.deps.archiveSession(sid);
            archivedSessionIds.push(sid);
          } catch (error) {
            this.deps.log?.warn(`联动归档普通会话 ${sid} 失败：${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }

      const summaryParts = [`确认执行管家建议：完结 ${closedWorkstreamIds.length} 个事项`];
      if (skippedWorkstreamIds.length > 0) summaryParts.push(`剔除 ${skippedWorkstreamIds.length} 项`);
      if (archivedSessionIds.length > 0) summaryParts.push(`联动归档 ${archivedSessionIds.length} 条会话`);
      if (unmergedTargets.length > 0) summaryParts.push('含未合入分支强制确认');
      const entry = this.log({
        action: 'batch_close',
        ...(closedWorkstreamIds.length === 1 ? { workstreamId: closedWorkstreamIds[0] } : {}),
        actor: 'user',
        summary: `${summaryParts.join(' · ')}（可一键撤销）。`,
        diff: {
          type: 'batch_close',
          proposalId: id,
          workstreams: diffs,
          ...(archivedSessionIds.length ? { archivedSessionIds } : {})
        }
      });
      auditLogId = entry.id;

      const receiptLines = [
        `已按你的确认完成 Agentic 完结（提案：${proposal.summary}）：`,
        ...closedTitles.map(title => `- 已完结：${title}`),
        ...(skippedWorkstreamIds.length > 0 ? [`- 未勾选保留（仍保持进行中）：${skippedWorkstreamIds.length} 项`] : []),
        ...(archivedSessionIds.length > 0 ? [`- 联动归档已结束普通会话：${archivedSessionIds.length} 条`] : []),
        ...(unmergedTargets.length > 0 ? [`- 风险确认：已显式放行未合入分支（${unmergedTargets.map(u => u.branch).join('、')}）`] : []),
        ...(opts.comment?.trim() ? [`- 你的附言：${opts.comment.trim()}`] : []),
        '全部变更已写入可撤销审计记录，随时可在「变更记录」一键恢复。'
      ];
      await this.writeProposalReceipt(`用户确认执行：${proposal.summary}`, receiptLines.join('\n'));
    } else if (proposal.kind === 'reopen_workstreams') {
      const requestedSet = opts.workstreamIds ? new Set(opts.workstreamIds) : undefined;
      for (const wsId of proposal.workstreamIds ?? []) {
        if (requestedSet && !requestedSet.has(wsId)) continue;
        if (this.deps.store.getWorkstream(wsId)?.status === 'done') {
          this.reopen(wsId);
          reopenedWorkstreamIds.push(wsId);
        }
      }
      await this.writeProposalReceipt(
        `用户确认执行：${proposal.summary}`,
        `已按你的确认重新打开 ${reopenedWorkstreamIds.length} 个事项。`
      );
    } else if (proposal.kind === 'rename_workstream' && proposal.workstreamIds?.[0] && proposal.targetTitle) {
      this.update(proposal.workstreamIds[0], { title: proposal.targetTitle });
      await this.writeProposalReceipt(
        `用户确认执行：${proposal.summary}`,
        `已将事项重命名并锁定为「${proposal.targetTitle}」。`
      );
    } else if (proposal.kind === 'archive_sessions') {
      const requestedSet = opts.sessionIds ? new Set(opts.sessionIds) : undefined;
      const targets = (proposal.sessionIds ?? []).filter(sid => !requestedSet || requestedSet.has(sid));
      for (const sid of targets) {
        try {
          await this.deps.archiveSession?.(sid);
          archivedSessionIds.push(sid);
        } catch {
          // ignore individual failure
        }
      }
      const entry = this.log({
        action: 'archive_sessions',
        actor: 'user',
        summary: `你确认归档了 ${archivedSessionIds.length} 条会话（可一键撤销恢复）。`,
        ...(archivedSessionIds.length ? { diff: { type: 'archive_sessions', proposalId: id, sessionIds: archivedSessionIds } } : {})
      });
      auditLogId = entry.id;
      await this.writeProposalReceipt(
        `用户确认执行：${proposal.summary}`,
        `已按你的确认归档 ${archivedSessionIds.length} 条普通会话（可一键撤销恢复）。`
      );
    }

    this.deps.store.resolveProposal(id, 'applied');
    this.reconcilePendingProposals();
    this.changed();
    const applied: StewardApplyProposalOutcome = {
      proposalId: id,
      kind: proposal.kind,
      closedWorkstreamIds,
      reopenedWorkstreamIds,
      skippedWorkstreamIds,
      archivedSessionIds,
      ...(auditLogId ? { auditLogId } : {})
    };
    return {
      ...(await this.snapshotWithModel()),
      applied
    };
  }

  async dismissProposal(id: string, comment?: string): Promise<WorkstreamsSnapshot> {
    const proposal = this.deps.store.getProposal(id);
    if (!proposal) throw new RuntimeError('STEWARD_PROPOSAL_NOT_FOUND', '建议不存在', 404);
    if (proposal.status === 'pending') {
      this.deps.store.resolveProposal(id, 'dismissed');
      const note = comment?.trim() ? `（附言：${comment.trim()}）` : '';
      await this.writeProposalReceipt(
        `用户驳回建议：${proposal.summary}`,
        `已按你的决定忽略提案「${proposal.summary}」${note}，未修改任何事项或会话状态。`
      );
      this.changed();
    }
    return this.snapshotWithModel();
  }

  restoreProposal(id: string): WorkstreamsSnapshot {
    const proposal = this.deps.store.getProposal(id);
    if (!proposal) throw new RuntimeError('STEWARD_PROPOSAL_NOT_FOUND', '建议不存在', 404);
    if (proposal.status === 'dismissed') {
      this.deps.store.reopenProposal(id);
      this.reconcilePendingProposals();
      this.changed();
    }
    return this.snapshot();
  }

  private requireWorkstream(id: string) {
    const ws = this.deps.store.getWorkstream(id);
    if (!ws) throw new RuntimeError('WORKSTREAM_NOT_FOUND', `事项不存在：${id}`, 404);
    return ws;
  }

  /** 完结权在用户手里：分支未合入时必须显式 force，避免误关。 */
  close(id: string, force = false) {
    const ws = this.requireWorkstream(id);
    if (ws.status !== 'open') return this.snapshot();
    const unmerged = ws.deliverables.find(item => item.unmerged);
    if (unmerged && !force) {
      throw new RuntimeError('WORKSTREAM_UNMERGED_BRANCH', `${unmerged.label} 还没合入，确认后请再次提交并带上 force`, 409);
    }
    const before = pick(ws, TRACKED_FIELDS);
    const next: WorkstreamRecord = {
      ...ws, status: 'done', ball: 'done', stage: '已完结', nextAction: '', completionProposed: false,
      closedAt: now(), closedBy: 'user'
    };
    delete next.stalledSince;
    this.deps.store.saveWorkstream(next);
    this.log({
      action: 'close',
      workstreamId: id,
      summary: `${unmerged ? '分支未合入也选择完结。' : ''}管家只提议，完结由你拍板。`,
      actor: 'user',
      diff: { type: 'fields', workstreamId: id, before, after: pick(next, TRACKED_FIELDS) }
    });
    this.reconcilePendingProposals();
    this.changed();
    return this.snapshot();
  }

  reopen(id: string) {
    const ws = this.requireWorkstream(id);
    const before = pick(ws, TRACKED_FIELDS);
    const next: WorkstreamRecord = { ...ws, status: 'open', ball: 'ai_working', stage: ws.stageTrail[ws.stageIndex] ?? '执行' };
    delete next.closedAt;
    delete next.closedBy;
    this.deps.store.saveWorkstream(next);
    this.log({
      action: 'reopen', workstreamId: id, summary: '事项重新打开，交回管家继续梳理。', actor: 'user',
      diff: { type: 'fields', workstreamId: id, before, after: pick(next, TRACKED_FIELDS) }
    });
    this.notifyActivity(true);
    this.changed();
    return this.snapshot();
  }

  /**
   * 打回重看 / 返工：参考经典任务看板返工机制——
   * 若关联了 AssistantTask 则派发标准返工续做；若为解耦后的普通会话则派发打回重查消息（已归档会话自动恢复）；
   * 同步把事项拉回「AI 推进中 / 返工重看」状态，清理冲突的待确认完结提案并写入审计轨迹。
   */
  async rework(id: string, input: WorkstreamReworkInput): Promise<WorkstreamsSnapshot> {
    const reason = input.reason.trim().slice(0, 2000);
    if (!reason) throw new RuntimeError('EMPTY_REWORK_REASON', '打回重看的返工意见不能为空', 400);
    const ws = this.requireWorkstream(id);

    if (this.deps.listSessions) {
      const sessions = await Promise.resolve(this.deps.listSessions()).catch(() => []);
      this.cachedSessions = new Map(sessions.map(session => [session.id, session]));
    }
    const links = this.deps.store.listLinks(ws.id);
    const tasksById = new Map(this.deps.listTasks().map(t => [t.id, t]));
    const linkedTasks = links
      .filter(l => l.entityKind === 'task')
      .map(l => tasksById.get(l.entityId))
      .filter((t): t is AssistantTask => Boolean(t))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const linkedSessions = links
      .filter(l => l.entityKind === 'session')
      .map(l => this.cachedSessions.get(l.entityId))
      .filter((s): s is StewardSessionRecord => Boolean(s) && !isStewardSession(s))
      .sort((a, b) => (b.lastMessageAt ?? b.updatedAt).localeCompare(a.lastMessageAt ?? a.updatedAt));

    const targetTask = (input.targetTaskId ? linkedTasks.find(t => t.id === input.targetTaskId) : undefined) ?? linkedTasks[0];
    const targetSession = (input.targetSessionId ? linkedSessions.find(s => s.id === input.targetSessionId) : undefined) ?? linkedSessions[0];

    const reworkPrompt = [
      `【打回重看 / 返工意见】针对事项「${ws.title}」：`,
      reason,
      '',
      '请重新核查当前实现与结果，逐项修复或补齐验证证据后再汇报。'
    ].join('\n');

    let mode: WorkstreamReworkOutcome['mode'] = 'reopened_only';
    let targetId: string | undefined;
    let targetTitle: string | undefined;

    if (targetTask && this.deps.reworkAssistantTask) {
      await this.deps.reworkAssistantTask(targetTask.id, reworkPrompt);
      mode = 'assistant_task';
      targetId = targetTask.id;
      targetTitle = taskTitle(targetTask);
    } else if (targetSession && this.deps.dispatchSessionMessage) {
      await this.deps.dispatchSessionMessage(targetSession.id, reworkPrompt);
      mode = 'regular_session';
      targetId = targetSession.id;
      targetTitle = sessionTitle(targetSession);
    }

    const before = pick(ws, TRACKED_FIELDS);
    const next: WorkstreamRecord = {
      ...ws,
      status: 'open',
      ball: 'ai_working',
      stage: '返工重看',
      stageIndex: Math.min(1, Math.max(0, ws.stageTrail.length - 1)),
      progress: `已打回重看：${shortTitle(reason, 68)}`,
      nextAction: '',
      completionProposed: false,
      lastActivityAt: now()
    };
    delete next.closedAt;
    delete next.closedBy;
    delete next.stalledSince;
    this.deps.store.saveWorkstream(next);

    // 若有待确认的完结提案包含此事项，立即把此事项剔除（若提案空则自动收起），防脏卡片误关刚打回的事项。
    for (const proposal of this.deps.store.listProposals(50)) {
      if (proposal.status !== 'pending' || proposal.kind !== 'close_workstreams') continue;
      if (!proposal.workstreamIds?.includes(id)) continue;
      const remaining = proposal.workstreamIds.filter(wsId => wsId !== id);
      if (remaining.length === 0) {
        this.deps.store.resolveProposal(proposal.id, 'dismissed');
      } else {
        this.deps.store.updateProposalWorkstreams(proposal.id, remaining);
      }
    }

    const targetNote = mode === 'assistant_task'
      ? `并派回侧边便签「${shortTitle(targetTitle ?? targetId ?? '', 32)}」重做`
      : mode === 'regular_session'
        ? `并派回会话「${shortTitle(targetTitle ?? targetId ?? '', 32)}」重查`
        : '并已重新打开事项';
    this.log({
      action: 'rework',
      workstreamId: id,
      actor: 'user',
      summary: `打回重看：「${shortTitle(reason, 72)}」${targetNote}。`,
      diff: { type: 'fields', workstreamId: id, before, after: pick(next, TRACKED_FIELDS) }
    });
    await this.writeProposalReceipt(
      `用户打回重看：${ws.title}`,
      `已将事项「${ws.title}」打回重看（意见：${reason}），${targetNote}，事项状态已切换为「AI 推进中 · 返工重看」。`
    );

    this.notifyActivity(true);
    this.changed();
    const reworked: WorkstreamReworkOutcome = {
      workstreamId: id,
      mode,
      ...(targetId ? { targetId } : {}),
      ...(targetTitle ? { targetTitle } : {})
    };
    return {
      ...(await this.snapshotWithModel()),
      reworked
    };
  }

  update(id: string, patch: { title?: string; pinned?: boolean }) {
    const ws = this.requireWorkstream(id);
    const before = pick(ws, TRACKED_FIELDS);
    const next: WorkstreamRecord = { ...ws };
    const summaries: string[] = [];
    if (patch.title !== undefined) {
      const title = patch.title.trim().slice(0, 80);
      if (!title) throw new RuntimeError('INVALID_WORKSTREAM_TITLE', '事项名不能为空', 400);
      if (title !== ws.title) {
        next.title = title;
        next.titleLocked = true;
        summaries.push(`标题锁定为「${title}」，管家之后不再覆写`);
      }
    }
    if (patch.pinned !== undefined && patch.pinned !== ws.pinned) {
      next.pinned = patch.pinned;
      summaries.push(patch.pinned ? '置顶' : '取消置顶');
    }
    if (!summaries.length) return this.snapshot();
    this.deps.store.saveWorkstream(next);
    this.log({
      action: 'user_edit', workstreamId: id, summary: `${summaries.join('；')}。`, actor: 'user',
      diff: { type: 'fields', workstreamId: id, before, after: pick(next, TRACKED_FIELDS) }
    });
    this.changed();
    return this.snapshot();
  }

  /** 真实撤销 / 恢复：按审计日志里的 diff 回放（含批量完结与关联会话归档的原子回退），并记住用户拒绝的归并。 */
  async toggleLog(id: string): Promise<WorkstreamsSnapshot> {
    const entry = this.deps.store.getLog(id);
    if (!entry) throw new RuntimeError('STEWARD_LOG_NOT_FOUND', '日志不存在', 404);
    if (!entry.diff || !isReversibleStewardLog(entry)) throw new RuntimeError('STEWARD_LOG_NOT_REVERSIBLE', '这条记录不可撤销', 400);
    const undo = !entry.revertedAt;
    const store = this.deps.store;
    const diff: StewardLogDiff = entry.diff;
    if (diff.type === 'fields') {
      const ws = this.requireWorkstream(diff.workstreamId);
      store.saveWorkstream(applyFields(ws, undo ? diff.before : diff.after));
    } else if (diff.type === 'batch_close') {
      for (const item of diff.workstreams) {
        const ws = store.getWorkstream(item.workstreamId);
        if (!ws) continue;
        store.saveWorkstream(applyFields(ws, undo ? item.before : item.after));
      }
      for (const sid of diff.archivedSessionIds ?? []) {
        if (undo) {
          await this.deps.unarchiveSession?.(sid).catch(() => undefined);
        } else {
          await this.deps.archiveSession?.(sid).catch(() => undefined);
        }
      }
    } else if (diff.type === 'archive_sessions') {
      for (const sid of diff.sessionIds) {
        if (undo) {
          await this.deps.unarchiveSession?.(sid).catch(() => undefined);
        } else {
          await this.deps.archiveSession?.(sid).catch(() => undefined);
        }
      }
    } else if (diff.type === 'link') {
      const rejected = new Set(store.getJson<string[]>(REJECTED_KEY, []));
      const key = `${diff.entityId}->${diff.workstreamId}`;
      if (undo) {
        store.removeLink(diff.workstreamId, diff.entityKind, diff.entityId);
        rejected.add(key);
      } else {
        store.addLink({ workstreamId: diff.workstreamId, entityKind: diff.entityKind, entityId: diff.entityId, role: 'primary', linkedBy: 'user' });
        rejected.delete(key);
      }
      store.setJson(REJECTED_KEY, [...rejected]);
    } else if (diff.type === 'create') {
      const ws = this.requireWorkstream(diff.workstreamId);
      store.saveWorkstream({ ...ws, status: undo ? 'dismissed' : 'open' });
    } else if (diff.type === 'ignore') {
      const ignoreKey = diff.entityKind === 'session' ? IGNORED_SESSIONS_KEY : IGNORED_KEY;
      const ignored = new Set(store.getJson<string[]>(ignoreKey, []));
      const restored = store.getJson<Record<string, string>>(IGNORE_RESTORE_KEY, {})[entry.id];
      if (undo) {
        ignored.delete(diff.taskId);
        let wsId = diff.workstreamId ?? restored;
        if (wsId && store.getWorkstream(wsId)) {
          store.saveWorkstream({ ...store.getWorkstream(wsId)!, status: 'open' });
        } else {
          const ws = store.createWorkstream({ title: shortTitle(diff.title), ball: 'ready_to_close', stage: '建议完结', progress: '一次性问答，由你决定是否保留。', nextAction: '确认没有遗留，就可以完结' });
          store.addLink({ workstreamId: ws.id, entityKind: diff.entityKind ?? 'task', entityId: diff.taskId, role: 'primary', linkedBy: 'user' });
          wsId = ws.id;
        }
        store.setJson(ignoreKey, [...ignored]);
        store.setLogReverted(id, true);
        this.rewriteIgnoreDiff(entry, wsId);
        this.changed();
        this.notifyActivity(true);
        return this.snapshotWithModel();
      }
      ignored.add(diff.taskId);
      const restoreId = diff.workstreamId ?? restored;
      if (restoreId) {
        const ws = store.getWorkstream(restoreId);
        if (ws) store.saveWorkstream({ ...ws, status: 'dismissed' });
      }
      store.setJson(ignoreKey, [...ignored]);
    }
    store.setLogReverted(id, undo);
    this.reconcilePendingProposals();
    this.changed();
    this.notifyActivity(true);
    return this.snapshotWithModel();
  }

  private rewriteIgnoreDiff(entry: StewardLogEntry, workstreamId?: string) {
    if (!workstreamId || entry.diff?.type !== 'ignore') return;
    const mapping = this.deps.store.getJson<Record<string, string>>(IGNORE_RESTORE_KEY, {});
    mapping[entry.id] = workstreamId;
    this.deps.store.setJson(IGNORE_RESTORE_KEY, mapping);
  }

  snapshot(): WorkstreamsSnapshot {
    const store = this.deps.store;
    const state = this.readState();
    const tasks = new Map(this.deps.listTasks().map(task => [task.id, task]));
    const links = store.listLinks();
    const restore = store.getJson<Record<string, string>>(IGNORE_RESTORE_KEY, {});
    const cardTitles = store.getJson<Record<string, string>>(CARD_TITLES_KEY, {});
    const workstreams: WorkstreamView[] = store.listWorkstreams()
      .map(ws => {
        const wsLinks = links.filter(link => link.workstreamId === ws.id);
        const wsTasks: WorkstreamTaskView[] = wsLinks
          .filter(link => link.entityKind === 'task')
          .map(link => tasks.get(link.entityId))
          .filter((task): task is AssistantTask => Boolean(task))
          .map(task => {
            const remoteNodeId = task.nodeId && task.nodeId !== LOCAL_NODE_ID ? task.nodeId : undefined;
            const remoteNodeName = remoteNodeId ? (task.nodeName || this.deps.resolveNodeName?.(remoteNodeId) || remoteNodeId) : undefined;
            return {
              id: task.id,
              title: taskTitle(task),
              state: task.state,
              ...(task.outcome ? { outcome: task.outcome } : {}),
              ...(task.state === 'needs_user' && task.lastStopReason ? { stopReason: task.lastStopReason } : {}),
              ...(task.agentId ? { agentId: task.agentId } : {}),
              ...(task.sessionId ? { sessionId: task.sessionId } : {}),
              ...(remoteNodeId ? { nodeId: remoteNodeId, nodeName: remoteNodeName } : {}),
              updatedAt: task.updatedAt
            };
          });
        const boundSessionIds = new Set(wsTasks.map(task => task.sessionId).filter((id): id is string => Boolean(id)));
        const wsSessions: WorkstreamSessionView[] = wsLinks
          .filter(link => link.entityKind === 'session')
          .map(link => this.cachedSessions.get(link.entityId))
          .filter((session): session is StewardSessionRecord => session !== undefined && !isStewardSession(session) && !boundSessionIds.has(session.id))
          .map(session => {
            const remoteNodeId = session.nodeId && session.nodeId !== LOCAL_NODE_ID ? session.nodeId : undefined;
            const remoteNodeName = remoteNodeId ? (session.nodeName || this.deps.resolveNodeName?.(remoteNodeId) || remoteNodeId) : undefined;
            return {
              id: session.id,
              title: sessionTitle(session),
              state: session.state,
              ...(session.interruptIntent ? { interruptIntent: session.interruptIntent } : {}),
              agentId: session.agentId,
              cwd: session.cwd,
              ...(session.model ? { model: session.model } : {}),
              ...(session.source ? { source: session.source } : {}),
              ...(remoteNodeId ? { nodeId: remoteNodeId, nodeName: remoteNodeName } : {}),
              updatedAt: session.updatedAt,
              ...(session.lastMessageAt ? { lastMessageAt: session.lastMessageAt } : {})
            };
          });
        return {
          ...ws,
          tasks: wsTasks,
          sessions: wsSessions,
          pendingCards: ws.cardIds.map(key => ({ ...splitCardKey(key), title: cardTitles[key] ?? '' }))
        };
      });
    const logs = store.listLogs(60).map(entry => (entry.diff?.type === 'ignore' && restore[entry.id]
      ? { ...entry, diff: { ...entry.diff, workstreamId: restore[entry.id] } }
      : entry));
    const steward: StewardState = {
      enabled: state.enabled,
      autoTrack: state.autoTrack,
      includeRegularSessions: state.includeRegularSessions,
      ...(state.confirmedAt ? { confirmedAt: state.confirmedAt } : {}),
      ...(state.sessionId ? { sessionId: state.sessionId } : {}),
      ancestorSessionIds: state.ancestorSessionIds,
      ...(state.agentId ? { agentId: state.agentId } : {}),
      sessionState: !state.enabled ? 'off' : this.syncing ? 'thinking' : 'idle',
      acp: Boolean(this.deps.acp),
      generation: state.generation,
      model: state.model ?? 'rules',
      ...(state.reasoningEffort ? { reasoningEffort: state.reasoningEffort } : {}),
      llm: Boolean(this.deps.acp && state.enabled),
      rounds: state.rounds,
      maxRounds: MAX_ROUNDS,
      contextPercent: this.contextPercent(state),
      callsToday: state.callsToday,
      dailyBudget: DAILY_BUDGET,
      mode: state.mode,
      syncing: this.syncing,
      ...(state.lastSyncAt ? { lastSyncAt: state.lastSyncAt } : {}),
      ...(state.lastError ? { lastError: state.lastError } : {}),
      usage: EMPTY_USAGE,
      availableAgents: []
    };
    const workstreamsById = new Map(workstreams.map(ws => [ws.id, ws]));
    const proposals = store.listProposals(20).map(item => this.enrichProposal(item, workstreamsById));
    return {
      workstreams,
      steward,
      prefs: store.listPrefs(),
      logs,
      proposals
    };
  }

  async snapshotWithModel(): Promise<WorkstreamsSnapshot> {
    if (this.deps.listSessions) {
      const sessions = await Promise.resolve(this.deps.listSessions()).catch(() => []);
      this.cachedSessions = new Map(sessions.map(session => [session.id, session]));
    }
    const snap = this.snapshot();
    if (!this.deps.acp) return snap;

    const [agents, liveSession, usage] = await Promise.all([
      this.deps.acp.listAgents().catch(() => [] as StewardAgentOption[]),
      snap.steward.sessionId ? this.deps.acp.getSession(snap.steward.sessionId).catch(() => undefined) : Promise.resolve(undefined),
      (() => {
        const ids = [...new Set([
          ...(snap.steward.sessionId ? [snap.steward.sessionId] : []),
          ...snap.steward.ancestorSessionIds
        ])];
        return ids.length ? this.deps.acp!.getUsage(ids, today()).catch(() => EMPTY_USAGE) : Promise.resolve(EMPTY_USAGE);
      })()
    ]);

    const resolvedAgent = (snap.steward.agentId ? agents.find(a => a.id === snap.steward.agentId) : undefined)
      ?? (liveSession ? agents.find(a => a.id === liveSession.agentId) : undefined)
      ?? agents[0];
    const knownModelIds = await this.getKnownModelIdSet(resolvedAgent?.id);

    // 兼容清洗 SQLite 中历史版本落盘的脏 steward.model（如 Agent 展示名 "Google Antigravity" 或 agentId），
    // 并严禁将 resolvedAgent.name 回退成 model ID（展示名只写入 agentName）。
    const persisted = this.readState();
    if (this.sanitizePersistedModel(persisted, agents, knownModelIds)) {
      this.writeState(persisted);
    }
    const liveMatchesAgent = Boolean(liveSession && (!resolvedAgent || liveSession.agentId === resolvedAgent.id));
    const cleanedLiveModel = liveMatchesAgent ? sanitizeStewardModel(liveSession?.model, agents, knownModelIds) : undefined;
    const cleanedPersistedModel = sanitizeStewardModel(persisted.model, agents, knownModelIds);
    const cleanedAgentModel = sanitizeStewardModel(resolvedAgent?.model, agents, knownModelIds);
    const resolvedModel = cleanedLiveModel ?? cleanedPersistedModel ?? cleanedAgentModel ?? 'rules';

    const sessionBusy = liveSession ? isSessionRunning(liveSession) : false;

    return {
      ...snap,
      steward: {
        ...snap.steward,
        ...(resolvedAgent ? { agentId: resolvedAgent.id, agentName: resolvedAgent.name } : {}),
        model: resolvedModel,
        ...(liveMatchesAgent && liveSession?.reasoningEffort ? { reasoningEffort: liveSession.reasoningEffort } : snap.steward.reasoningEffort ? { reasoningEffort: snap.steward.reasoningEffort } : {}),
        llm: Boolean(resolvedAgent),
        acp: true,
        syncing: snap.steward.syncing || sessionBusy,
        sessionState: !snap.steward.enabled ? 'off' : liveSession?.state ?? (snap.steward.syncing ? 'thinking' : 'idle'),
        usage,
        availableAgents: agents.map(agent => {
          const cleanModel = sanitizeStewardModel(agent.model, agents);
          return cleanModel ? { id: agent.id, name: agent.name, model: cleanModel } : { id: agent.id, name: agent.name };
        })
      }
    };
  }
}

export function splitCardKey(key: string): { pluginId: string; instanceId: string } {
  const index = key.lastIndexOf(':');
  return index > 0 ? { pluginId: key.slice(0, index), instanceId: key.slice(index + 1) } : { pluginId: key, instanceId: '' };
}
