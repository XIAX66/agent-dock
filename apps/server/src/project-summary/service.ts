import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import type { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import {
  now,
  projectSummaryPayloadSchema,
  RuntimeError,
  type ProjectLiveAlert,
  type ProjectLiveSessionStats,
  type ProjectRecord,
  type ProjectRepoPulse,
  type ProjectSummaryBlocker,
  type ProjectSummaryCompletedItem,
  type ProjectSummaryPayload,
  type ProjectSummaryRecord,
  type ProjectSummarySource,
  type ProjectSummaryWorkItem,
  type ProjectUsageSnapshot,
  type RepositoryBundle,
  type Session,
  type TaskRecord,
  type ToolRiskPolicy
} from '@agent-dock/agent-dock-shared';
import type { LlmEndpointService } from '../llm/service.js';
import { createUsageBackfiller } from '../usage-backfill.js';

const execFileAsync = promisify(execFile);

export type ProjectSummaryRefreshMode = 'auto' | 'llm' | 'acp' | 'heuristic';

export interface ProjectSummaryModelPref {
  agentId?: string;
  model?: string;
  reasoningEffort?: string;
}

interface StoredProjectSummaryPrefs {
  default?: ProjectSummaryModelPref;
  byProject?: Record<string, ProjectSummaryModelPref>;
}

const PROJECT_SUMMARY_PREFS_CONFIG_KEY = 'project.summary.prefs';

function normalizeSummaryPref(raw?: ProjectSummaryModelPref | null): ProjectSummaryModelPref {
  const agentId = raw?.agentId?.trim() || undefined;
  const model = raw?.model?.trim() || undefined;
  const reasoningEffort = raw?.reasoningEffort?.trim() || undefined;
  return {
    ...(agentId ? { agentId } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {})
  };
}

export interface ProjectSummaryBoardResponse {
  project: ProjectRecord & { exists: boolean };
  summary: ProjectSummaryRecord;
  repoPulse: ProjectRepoPulse;
  stats: ProjectLiveSessionStats;
  usage: ProjectUsageSnapshot;
  liveAlerts: ProjectLiveAlert[];
  llmConfigured: boolean;
  summaryPref?: ProjectSummaryModelPref;
}

export interface ProjectSummaryServiceOptions {
  runtime: AgentDockRuntime;
  repos: RepositoryBundle;
  llm?: Pick<LlmEndpointService, 'endpoint' | 'run'>;
  /** 防抖间隔（毫秒），默认 3 分钟。 */
  debounceMs?: number;
  /** 可注入 git 采集器（测试用）。 */
  collectRepoPulse?: (cwd: string) => Promise<ProjectRepoPulse>;
}

const RUNNING_STATES = new Set<Session['state']>(['starting', 'thinking', 'running_tool', 'interrupting']);
const SUMMARY_SESSION_SOURCE = 'project-summary';

/**
 * 统一识别“当前处于失败/上一轮失败后回到 idle”的会话：
 * runtime 在普通轮次失败后会把会话状态重置回 `idle` 并保留 `session.error` / 末轮 `failed` 任务；
 * 一旦后续出现新的 `completed` 任务，则不再将历史错误视为当前阻塞。
 */
function getSessionFailureDetail(session: Session, tasks: readonly TaskRecord[]): string | undefined {
  const latestTask = tasks[tasks.length - 1];
  if (session.state === 'failed') {
    return clip(session.error || latestTask?.finalText, 180) || '上一轮执行失败';
  }
  if (session.state === 'idle') {
    if (latestTask?.status === 'failed') {
      return clip(session.error || latestTask.finalText, 180) || '上一轮执行失败';
    }
    if ((!latestTask || latestTask.status !== 'completed') && session.error?.trim()) {
      return clip(session.error, 180);
    }
  }
  return undefined;
}

function clip(text: string | null | undefined, max = 260): string {
  const normalized = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  return normalized.length > max ? `${normalized.slice(0, max - 1)}…` : normalized;
}

function stripMarkdownFence(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/i.exec(trimmed);
  if (fenced?.[1]) return fenced[1].trim();
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

async function runGit(cwd: string, args: string[], timeoutMs = 3_000): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', args, { cwd, timeout: timeoutMs, maxBuffer: 512 * 1024 });
    return stdout.trim();
  } catch {
    return undefined;
  }
}

export async function collectRepoPulse(cwd: string): Promise<ProjectRepoPulse> {
  const inside = await runGit(cwd, ['rev-parse', '--is-inside-work-tree']);
  if (inside !== 'true') {
    return { isGitRepo: false, dirtyCount: 0, dirtyFiles: [], recentCommits: [] };
  }
  const [branch, headSha, porcelain, logOut] = await Promise.all([
    runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']),
    runGit(cwd, ['rev-parse', '--short', 'HEAD']),
    runGit(cwd, ['status', '--porcelain']),
    runGit(cwd, ['log', '-n', '8', '--pretty=format:%h\t%s\t%cI'])
  ]);
  const dirtyLines = porcelain ? porcelain.split('\n').map(line => line.trimEnd()).filter(Boolean) : [];
  const dirtyFiles = dirtyLines.slice(0, 12).map(line => line.slice(3).trim() || line.trim());
  const recentCommits = logOut
    ? logOut.split('\n').filter(Boolean).map(line => {
        const [sha = '', message = '', date] = line.split('\t');
        return { sha, message, ...(date ? { date } : {}) };
      })
    : [];
  return {
    isGitRepo: true,
    ...(branch ? { branch } : {}),
    ...(headSha ? { headSha } : {}),
    dirtyCount: dirtyLines.length,
    dirtyFiles,
    recentCommits
  };
}

async function readReadmeSnippet(cwd: string): Promise<string | undefined> {
  for (const name of ['README.md', 'README_zh.md', 'readme.md']) {
    try {
      const content = await readFile(join(cwd, name), 'utf8');
      const cleaned = content.trim();
      if (cleaned) return cleaned.slice(0, 1200);
    } catch {
      // try next
    }
  }
  return undefined;
}

interface ProjectSnapshotContext {
  project: ProjectRecord;
  exists: boolean;
  sessions: Session[];
  sessionTasks: Map<string, TaskRecord[]>;
  repoPulse: ProjectRepoPulse;
  stats: ProjectLiveSessionStats;
  usage: ProjectUsageSnapshot;
  liveAlerts: ProjectLiveAlert[];
  watermarkTaskUpdatedAt: string | null;
}

function buildHeuristicSummary(ctx: ProjectSnapshotContext): ProjectSummaryPayload {
  const { project, sessions, sessionTasks, repoPulse, stats, liveAlerts } = ctx;
  const activeWork: ProjectSummaryWorkItem[] = [];
  const recentCompleted: ProjectSummaryCompletedItem[] = [];
  const blockers: ProjectSummaryBlocker[] = liveAlerts.map(alert => ({
    level: alert.level,
    title: alert.kind === 'permission'
      ? `等待权限确认：${alert.sessionTitle}`
      : alert.kind === 'failed'
        ? `执行失败：${alert.sessionTitle}`
        : `意外中断：${alert.sessionTitle}`,
    reason: alert.detail,
    sessionId: alert.sessionId,
    agentId: alert.agentId,
    suggestedAction: alert.kind === 'permission' ? '打开对应会话审批通过或拒绝' : '打开会话查看错误并重试'
  }));

  const sortedSessions = [...sessions].sort((a, b) =>
    (b.lastMessageAt ?? b.updatedAt).localeCompare(a.lastMessageAt ?? a.updatedAt)
  );

  for (const session of sortedSessions) {
    if (session.archivedAt) continue;
    const tasks = sessionTasks.get(session.id) ?? [];
    const latestTask = tasks[tasks.length - 1];
    const title = session.title || clip(latestTask?.prompt, 60) || `${session.agentId} 会话`;
    const isRunning = RUNNING_STATES.has(session.state);
    const isWaiting = session.state === 'waiting_for_permission';
    const isFailed = Boolean(getSessionFailureDetail(session, tasks));

    if (isRunning || isWaiting || isFailed || activeWork.length < 6) {
      const status: ProjectSummaryWorkItem['status'] = isWaiting
        ? 'waiting'
        : isRunning
          ? 'running'
          : isFailed
            ? 'blocked'
            : 'idle';
      if (isRunning || isWaiting || isFailed || latestTask?.status === 'queued' || latestTask?.status === 'running') {
        activeWork.push({
          title,
          status,
          agentId: session.agentId,
          sessionId: session.id,
          summary: clip(latestTask?.finalText || latestTask?.prompt || session.error || '会话已就绪', 180),
          updatedAt: session.lastMessageAt ?? session.updatedAt
        });
      }
    }

    for (let i = tasks.length - 1; i >= 0 && recentCompleted.length < 8; i--) {
      const task = tasks[i]!;
      if (task.status !== 'completed') continue;
      recentCompleted.push({
        title: clip(task.prompt, 72) || title,
        outcome: clip(task.finalText, 200) || '已完成',
        sessionId: session.id,
        agentId: session.agentId,
        completedAt: task.updatedAt
      });
      break;
    }
  }

  const parts: string[] = [];
  if (project.description) parts.push(clip(project.description, 100));
  if (stats.runningSessions > 0) parts.push(`当前有 ${stats.runningSessions} 个会话运行中`);
  if (stats.waitingPermissionSessions > 0) parts.push(`${stats.waitingPermissionSessions} 项待审批`);
  if (stats.failedSessions > 0) parts.push(`${stats.failedSessions} 个会话报错待处理`);
  if (stats.completedTasks > 0) parts.push(`累计完成 ${stats.completedTasks} 轮任务`);
  if (repoPulse.isGitRepo && repoPulse.branch) {
    parts.push(`Git 分支 ${repoPulse.branch}${repoPulse.dirtyCount > 0 ? `（${repoPulse.dirtyCount} 处未提交改动）` : ''}`);
  }

  const headline = parts.length > 0
    ? parts.join('；')
    : `项目 ${project.name} 已就绪，暂无历史任务。点击右上角「新建会话」开始协作。`;

  const keyDecisions = repoPulse.recentCommits.slice(0, 4).map(commit => `[${commit.sha}] ${commit.message}`);
  const nextSteps: string[] = [];
  if (stats.waitingPermissionSessions > 0) nextSteps.push('优先处理待审批权限请求，解除阻塞');
  if (stats.failedSessions > 0) nextSteps.push('检查失败会话日志并重试或调整提示词');
  if (repoPulse.dirtyCount > 0) nextSteps.push(`工作区有 ${repoPulse.dirtyCount} 个未提交改动文件，完成后及时提交`);
  if (nextSteps.length === 0 && stats.totalSessions === 0) nextSteps.push('使用 Claude / Codex / Antigravity 创建首个项目会话');

  return {
    headline,
    stage: stats.waitingPermissionSessions > 0 || stats.failedSessions > 0
      ? '需要关注'
      : stats.runningSessions > 0
        ? '活跃推进中'
        : stats.completedTasks > 0
          ? '稳态维护'
          : '初始化',
    activeWork: activeWork.slice(0, 8),
    blockers: blockers.slice(0, 8),
    recentCompleted: recentCompleted.slice(0, 8),
    keyDecisions,
    nextSteps
  };
}

function buildSummarizerPrompt(ctx: ProjectSnapshotContext, previous?: ProjectSummaryRecord, readmeSnippet?: string): { systemPrompt: string; prompt: string } {
  const systemPrompt = [
    '你是研发项目总结看板助手。你的任务是基于项目的会话活动、任务记录、Git 仓动态和历史摘要，提炼一份精炼、准确、可行动的中文项目总结 JSON。',
    '要求：',
    '1. 严格只输出一个合法 JSON 对象，不要输出任何额外解释文字。',
    '2. 绝对不要编造不存在的 sessionId、任务、文件或提交记录；sessionId 和 agentId 必须原样来自输入。',
    '3. JSON 结构必须严格符合：',
    '{',
    '  "headline": "一句话概括项目当前核心进展与状态（不超过120字）",',
    '  "stage": "当前阶段标签，如：活跃开发中 / 联调验收 / 存在阻塞 / 稳态维护",',
    '  "activeWork": [{ "title": "事项标题", "status": "running|waiting|idle|blocked", "agentId": "claude|codex|antigravity", "sessionId": "原样sessionId", "summary": "当前进展摘要", "updatedAt": "ISO时间" }],',
    '  "blockers": [{ "level": "urgent|warn", "title": "阻塞标题", "reason": "原因", "sessionId": "原样sessionId", "agentId": "原样agentId", "suggestedAction": "建议操作" }],',
    '  "recentCompleted": [{ "title": "已完成事项", "outcome": "核心产出/结果", "sessionId": "原样sessionId", "agentId": "原样agentId", "completedAt": "ISO时间" }],',
    '  "keyDecisions": ["关键技术决策或重要变更（最多6条）"],',
    '  "nextSteps": ["建议的下一步动作（最多5条）"]',
    '}'
  ].join('\n');

  const recentSessionsBrief = [...ctx.sessions]
    .sort((a, b) => (b.lastMessageAt ?? b.updatedAt).localeCompare(a.lastMessageAt ?? a.updatedAt))
    .slice(0, 15)
    .map(session => {
      const tasks = (ctx.sessionTasks.get(session.id) ?? []).slice(-4).map(task => ({
        status: task.status,
        prompt: clip(task.prompt, 240),
        finalText: clip(task.finalText, 360),
        updatedAt: task.updatedAt
      }));
      return {
        sessionId: session.id,
        agentId: session.agentId,
        title: session.title || basename(session.cwd),
        state: session.state,
        archived: Boolean(session.archivedAt),
        error: session.error ? clip(session.error, 180) : undefined,
        updatedAt: session.lastMessageAt ?? session.updatedAt,
        recentTasks: tasks
      };
    });

  const payload = {
    project: {
      name: ctx.project.name,
      cwd: ctx.project.cwd,
      description: ctx.project.description || undefined,
      defaultAgentId: ctx.project.defaultAgentId || undefined
    },
    stats: ctx.stats,
    liveAlerts: ctx.liveAlerts,
    repoPulse: ctx.repoPulse,
    readmeSnippet: readmeSnippet ? clip(readmeSnippet, 800) : undefined,
    previousSummary: previous?.source !== 'heuristic' ? previous?.summary : undefined,
    sessions: recentSessionsBrief
  };

  return {
    systemPrompt,
    prompt: `请基于以下项目上下文，生成最新的项目总结看板 JSON：\n${JSON.stringify(payload, null, 2)}`
  };
}

export class ProjectSummaryService {
  private readonly backfiller: ReturnType<typeof createUsageBackfiller>;
  private readonly debounceMs: number;
  private readonly inFlight = new Map<string, Promise<ProjectSummaryRecord>>();
  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private unsubscribeTurn?: () => void;
  private closed = false;

  constructor(private readonly options: ProjectSummaryServiceOptions) {
    this.debounceMs = Math.max(0, options.debounceMs ?? 3 * 60_000);
    this.backfiller = createUsageBackfiller({
      listSessions: () => options.runtime.listSessions(),
      saveTurnUsage: record => options.repos.usage.save(record)
    });
  }

  start(): void {
    if (this.unsubscribeTurn) return;
    this.unsubscribeTurn = this.options.runtime.onTurnEvent(event => {
      if (this.closed) return;
      if (event.sessionSource === SUMMARY_SESSION_SOURCE) return;
      if (!['completed', 'failed', 'waiting_approval', 'interrupted'].includes(event.kind)) return;
      void this.scheduleRefreshForSession(event.sessionId);
    });
  }

  close(): void {
    this.closed = true;
    this.unsubscribeTurn?.();
    this.unsubscribeTurn = undefined;
    for (const timer of this.debounceTimers.values()) clearTimeout(timer);
    this.debounceTimers.clear();
  }

  private async scheduleRefreshForSession(sessionId: string): Promise<void> {
    try {
      const session = await this.options.runtime.getSession(sessionId);
      if (!session || session.source === SUMMARY_SESSION_SOURCE) return;
      const project = await this.options.repos.projects.getByCwd(session.cwd);
      if (!project || project.autoSummarize !== true) return;
      if (this.debounceTimers.has(project.id)) return;
      const timer = setTimeout(() => {
        this.debounceTimers.delete(project.id);
        if (this.closed) return;
        // 后台防抖刷新始终仅执行本地规则聚合，绝不在未经人工显式触发时外发模型或消耗额度。
        void this.refresh(project.cwd, { force: false, mode: 'heuristic' }).catch(() => undefined);
      }, this.debounceMs);
      timer.unref?.();
      this.debounceTimers.set(project.id, timer);
    } catch {
      // 后台自动总结失败不打断主流程
    }
  }

  private async collectContext(cwd: string): Promise<ProjectSnapshotContext> {
    await this.backfiller.sync().catch(() => undefined);
    let project = await this.options.repos.projects.getByCwd(cwd);
    const exists = await stat(cwd).then(info => info.isDirectory()).catch(() => false);
    if (!project) {
      if (!exists) throw new RuntimeError('PROJECT_NOT_FOUND', `项目不存在：${cwd}`, 404);
      project = await this.options.repos.projects.ensure(cwd);
    }

    const allSessions = await this.options.runtime.listSessions();
    const sessions = allSessions.filter(session => session.cwd === project.cwd && session.source !== SUMMARY_SESSION_SOURCE);

    const sessionTasks = new Map<string, TaskRecord[]>();
    let totalTasks = 0;
    let completedTasks = 0;
    let watermarkTaskUpdatedAt: string | null = null;

    await Promise.all(sessions.map(async session => {
      const tasks = await this.options.runtime.getTasks(session.id);
      sessionTasks.set(session.id, tasks);
      totalTasks += tasks.length;
      for (const task of tasks) {
        if (task.status === 'completed') completedTasks += 1;
        if (!watermarkTaskUpdatedAt || task.updatedAt > watermarkTaskUpdatedAt) {
          watermarkTaskUpdatedAt = task.updatedAt;
        }
      }
    }));

    const agentMap = new Map<string, { agentId: string; sessions: number; running: number }>();
    let activeSessions = 0;
    let runningSessions = 0;
    let waitingPermissionSessions = 0;
    let failedSessions = 0;
    const liveAlerts: ProjectLiveAlert[] = [];

    for (const session of sessions) {
      const tasks = sessionTasks.get(session.id) ?? [];
      const failureDetail = getSessionFailureDetail(session, tasks);
      const isRunning = RUNNING_STATES.has(session.state);
      if (!session.archivedAt) activeSessions += 1;
      if (isRunning) runningSessions += 1;
      if (session.state === 'waiting_for_permission') waitingPermissionSessions += 1;
      if (failureDetail) failedSessions += 1;

      const entry = agentMap.get(session.agentId) ?? { agentId: session.agentId, sessions: 0, running: 0 };
      entry.sessions += 1;
      if (isRunning) entry.running += 1;
      agentMap.set(session.agentId, entry);

      const title = session.title || `${session.agentId} 会话`;
      if (session.state === 'waiting_for_permission') {
        liveAlerts.push({
          level: 'urgent',
          kind: 'permission',
          sessionId: session.id,
          sessionTitle: title,
          agentId: session.agentId,
          detail: 'Agent 正在等待你的权限确认',
          updatedAt: session.updatedAt
        });
      } else if (failureDetail) {
        liveAlerts.push({
          level: 'urgent',
          kind: 'failed',
          sessionId: session.id,
          sessionTitle: title,
          agentId: session.agentId,
          detail: failureDetail,
          updatedAt: session.updatedAt
        });
      } else if (session.state === 'interrupted' && session.interruptIntent === 'daemon_restart') {
        liveAlerts.push({
          level: 'warn',
          kind: 'interrupted',
          sessionId: session.id,
          sessionTitle: title,
          agentId: session.agentId,
          detail: '服务重启导致任务中断',
          updatedAt: session.updatedAt
        });
      }
    }

    const [repoPulse, usageSummary] = await Promise.all([
      exists
        ? (this.options.collectRepoPulse ?? collectRepoPulse)(project.cwd)
        : Promise.resolve<ProjectRepoPulse>({ isGitRepo: false, dirtyCount: 0, dirtyFiles: [], recentCommits: [] }),
      this.options.repos.usage.summary({ project: project.cwd }).catch(() => undefined)
    ]);

    const usage: ProjectUsageSnapshot = {
      turns: usageSummary?.totals.turnCount ?? 0,
      inputTokens: usageSummary?.totals.inputTokens ?? 0,
      outputTokens: usageSummary?.totals.outputTokens ?? 0,
      cacheReadTokens: usageSummary?.totals.cacheReadTokens ?? 0,
      cacheWriteTokens: usageSummary?.totals.cacheWriteTokens ?? 0,
      thoughtTokens: usageSummary?.totals.thoughtTokens ?? 0,
      totalTokens: usageSummary?.totals.totalTokens ?? 0,
      costUsd: usageSummary?.totals.costUsd ?? 0
    };

    return {
      project,
      exists,
      sessions,
      sessionTasks,
      repoPulse,
      stats: {
        totalSessions: sessions.length,
        activeSessions,
        runningSessions,
        waitingPermissionSessions,
        failedSessions,
        totalTasks,
        completedTasks,
        agentBreakdown: [...agentMap.values()].sort((a, b) => b.sessions - a.sessions)
      },
      usage,
      liveAlerts: liveAlerts.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
      watermarkTaskUpdatedAt
    };
  }

  async listSummaryMap(): Promise<Map<string, ProjectSummaryRecord>> {
    const list = await this.options.repos.projects.listSummaries?.() ?? [];
    return new Map(list.map(item => [item.projectId, item]));
  }

  async readSummaryPrefs(): Promise<StoredProjectSummaryPrefs> {
    const raw = await this.options.repos.config?.get(PROJECT_SUMMARY_PREFS_CONFIG_KEY);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw) as StoredProjectSummaryPrefs;
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  async getSummaryPref(cwd: string): Promise<ProjectSummaryModelPref> {
    const prefs = await this.readSummaryPrefs();
    if (prefs.byProject && Object.prototype.hasOwnProperty.call(prefs.byProject, cwd)) {
      return normalizeSummaryPref(prefs.byProject[cwd]);
    }
    return normalizeSummaryPref(prefs.default);
  }

  async saveSummaryPref(
    cwd: string,
    pref: ProjectSummaryModelPref,
    options: { scope?: 'project' | 'global' } = {}
  ): Promise<ProjectSummaryModelPref> {
    const normalized = normalizeSummaryPref(pref);
    const prefs = await this.readSummaryPrefs();
    const nextByProject = { ...(prefs.byProject ?? {}) };
    let nextDefault = prefs.default;
    if (options.scope === 'global') {
      nextDefault = normalized;
    } else {
      // 显式写入项目级槽位（即便清空为 `{}` 也不删键），避免回退到全局默认且绝不向其他项目泄漏。
      nextByProject[cwd] = normalized;
    }
    await this.options.repos.config?.set(
      PROJECT_SUMMARY_PREFS_CONFIG_KEY,
      JSON.stringify({
        ...(nextDefault ? { default: nextDefault } : {}),
        ...(Object.keys(nextByProject).length ? { byProject: nextByProject } : {})
      } satisfies StoredProjectSummaryPrefs)
    );
    return normalized;
  }

  async getBoard(cwd: string): Promise<ProjectSummaryBoardResponse> {
    const ctx = await this.collectContext(cwd);
    const llmConfigured = Boolean(await this.options.llm?.endpoint());
    const summaryPref = await this.getSummaryPref(ctx.project.cwd);
    let stored = await this.options.repos.projects.getSummary?.(ctx.project.id);

    if (!stored) {
      const time = now();
      stored = {
        projectId: ctx.project.id,
        cwd: ctx.project.cwd,
        revision: 1,
        status: 'idle',
        source: 'heuristic',
        modelUsed: null,
        watermarkTaskUpdatedAt: ctx.watermarkTaskUpdatedAt,
        gitHeadSha: ctx.repoPulse.headSha ?? null,
        summary: buildHeuristicSummary(ctx),
        error: null,
        generatedAt: time,
        createdAt: time,
        updatedAt: time
      };
      await this.options.repos.projects.saveSummary?.(stored);
      // 首次打开看板仅落本地启发式快照，绝不隐式调用外部 LLM 或本机 ACP；模型提炼仅由人工点击或显式 refresh 触发。
    } else if (stored.source === 'heuristic') {
      // 启发式快照实时刷新，确保页面看到最新状态
      stored = {
        ...stored,
        summary: buildHeuristicSummary(ctx),
        watermarkTaskUpdatedAt: ctx.watermarkTaskUpdatedAt,
        gitHeadSha: ctx.repoPulse.headSha ?? null,
        updatedAt: now()
      };
      await this.options.repos.projects.saveSummary?.(stored);
    }

    return {
      project: { ...ctx.project, exists: ctx.exists },
      summary: stored,
      repoPulse: ctx.repoPulse,
      stats: ctx.stats,
      usage: ctx.usage,
      liveAlerts: ctx.liveAlerts,
      llmConfigured,
      ...(summaryPref.agentId || summaryPref.model || summaryPref.reasoningEffort ? { summaryPref } : {})
    };
  }

  async refresh(
    cwd: string,
    options: {
      force?: boolean;
      mode?: ProjectSummaryRefreshMode;
      agentId?: string;
      model?: string;
      reasoningEffort?: string;
      saveAsDefault?: boolean;
      /** 可选安全门禁钩子：在无独立 LLM 端点、即将启动本机 ACP Agent 前校验；抛错时阻止启动并向上抛出。 */
      beforeAcpRun?: (input: { agentId: string; cwd: string }) => Promise<void> | void;
      /** 可选执行期工具风控策略：在启动本机 ACP Agent 总结时透传给 runtime.runOnce，供 PreToolUse Hook 强制执行。 */
      riskPolicy?: ToolRiskPolicy;
    } = {}
  ): Promise<ProjectSummaryRecord> {
    const ctx = await this.collectContext(cwd);
    if (options.saveAsDefault && (options.agentId || options.model || options.reasoningEffort)) {
      await this.saveSummaryPref(ctx.project.cwd, {
        agentId: options.agentId,
        model: options.model,
        reasoningEffort: options.reasoningEffort
      });
    }
    const mode = options.mode ?? 'auto';
    const policySig = options.riskPolicy
      ? `${options.riskPolicy.enabled ? '1' : '0'}:${options.riskPolicy.authorized ? '1' : '0'}:${options.riskPolicy.pattern ?? ''}`
      : 'none';
    const inFlightKey = [
      ctx.project.id,
      mode,
      options.agentId?.trim() || '',
      options.model?.trim() || '',
      options.reasoningEffort?.trim() || '',
      options.beforeAcpRun ? 'gated' : 'open',
      policySig
    ].join('\0');
    const existingInFlight = this.inFlight.get(inFlightKey);
    if (existingInFlight) return existingInFlight;

    const task = this.runRefresh(ctx, options).finally(() => {
      this.inFlight.delete(inFlightKey);
    });
    this.inFlight.set(inFlightKey, task);
    return task;
  }

  private async runRefresh(
    ctx: ProjectSnapshotContext,
    options: {
      force?: boolean;
      mode?: ProjectSummaryRefreshMode;
      agentId?: string;
      model?: string;
      reasoningEffort?: string;
      beforeAcpRun?: (input: { agentId: string; cwd: string }) => Promise<void> | void;
      riskPolicy?: ToolRiskPolicy;
    }
  ): Promise<ProjectSummaryRecord> {
    const mode = options.mode ?? 'auto';
    const existing = await this.options.repos.projects.getSummary?.(ctx.project.id);

    // 水位线未变化且已有非 heuristic 摘要且非强制刷新时，直接跳过节省 Token
    const watermarkUnchanged = Boolean(
      existing
      && existing.source !== 'heuristic'
      && existing.watermarkTaskUpdatedAt === ctx.watermarkTaskUpdatedAt
      && (existing.gitHeadSha ?? null) === (ctx.repoPulse.headSha ?? null)
    );
    if (!options.force && watermarkUnchanged && mode !== 'heuristic') {
      return existing!;
    }

    const baseTime = now();
    const nextRevision = (existing?.revision ?? 0) + 1;
    const generatingRecord: ProjectSummaryRecord = {
      projectId: ctx.project.id,
      cwd: ctx.project.cwd,
      revision: existing?.revision ?? 1,
      status: 'generating',
      source: existing?.source ?? 'heuristic',
      modelUsed: existing?.modelUsed ?? null,
      watermarkTaskUpdatedAt: existing?.watermarkTaskUpdatedAt ?? null,
      gitHeadSha: existing?.gitHeadSha ?? null,
      summary: existing?.summary ?? buildHeuristicSummary(ctx),
      error: null,
      generatedAt: existing?.generatedAt ?? null,
      createdAt: existing?.createdAt ?? baseTime,
      updatedAt: baseTime
    };
    await this.options.repos.projects.saveSummary?.(generatingRecord);

    const readmeSnippet = ctx.exists ? await readReadmeSnippet(ctx.project.cwd) : undefined;
    let source: ProjectSummarySource = 'heuristic';
    let modelUsed: string | null = null;
    let payload: ProjectSummaryPayload | undefined;
    let lastError: string | null = null;

    if (mode !== 'heuristic') {
      const llmEndpoint = await this.options.llm?.endpoint();
      const savedPref = await this.getSummaryPref(ctx.project.cwd);
      const explicitAgentId = options.agentId?.trim() || undefined;
      const requestedAgentId = explicitAgentId || savedPref.agentId;
      const explicitAcpSelection = Boolean(
        explicitAgentId
        || options.model?.trim()
        || options.reasoningEffort?.trim()
      );
      if ((mode === 'llm' || (mode === 'auto' && !explicitAcpSelection)) && llmEndpoint && this.options.llm) {
        try {
          const { systemPrompt, prompt } = buildSummarizerPrompt(ctx, existing, readmeSnippet);
          const result = await this.options.llm.run({
            systemPrompt,
            prompt,
            maxTokens: 1800,
            temperature: 0.2,
            timeoutMs: 45_000
          });
          const parsed = projectSummaryPayloadSchema.safeParse(JSON.parse(stripMarkdownFence(result.text)));
          if (!parsed.success) throw new Error('模型返回的看板 JSON 字段不合法');
          payload = parsed.data;
          source = 'llm';
          modelUsed = result.model ?? llmEndpoint.model;
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
          if (mode === 'llm') {
            // 显式指定 LLM 失败时保留旧摘要，标记 error 并回退返回
            const failedRecord: ProjectSummaryRecord = {
              ...generatingRecord,
              status: 'error',
              error: lastError,
              updatedAt: now()
            };
            await this.options.repos.projects.saveSummary?.(failedRecord);
            return failedRecord;
          }
        }
      }

      if (!payload && (mode === 'acp' || (mode === 'auto' && (!llmEndpoint || explicitAcpSelection) && options.force))) {
        const agents = await this.options.runtime.listAgents();
        const preferred = (requestedAgentId && agents.find(a => a.id === requestedAgentId))
          ?? (ctx.project.defaultAgentId && agents.find(a => a.id === ctx.project.defaultAgentId))
          ?? agents.find(a => a.id === 'claude')
          ?? agents.find(a => a.id === 'codex')
          ?? agents[0];
        if (preferred) {
          // 仅当最终选中的 Agent 与保存偏好或显式参数对应同一个 Agent 时才继承其模型与思考档位，避免跨 Agent 透传不兼容模型。
          const inheritSavedPref = Boolean(savedPref.agentId && preferred.id === savedPref.agentId);
          const useExplicitOverrides = !explicitAgentId || preferred.id === explicitAgentId;
          const effectiveModel = (useExplicitOverrides ? options.model?.trim() : undefined)
            || (inheritSavedPref ? savedPref.model : undefined);
          const effectiveEffort = (useExplicitOverrides ? options.reasoningEffort?.trim() : undefined)
            || (inheritSavedPref ? savedPref.reasoningEffort : undefined);
          if (options.beforeAcpRun) {
            try {
              await options.beforeAcpRun({ agentId: preferred.id, cwd: ctx.project.cwd });
            } catch (gateError) {
              const gateMessage = gateError instanceof Error ? gateError.message : String(gateError);
              await this.options.repos.projects.saveSummary?.({
                ...generatingRecord,
                status: 'error',
                error: gateMessage,
                updatedAt: now()
              });
              throw gateError;
            }
          }
          try {
            const { systemPrompt, prompt } = buildSummarizerPrompt(ctx, existing, readmeSnippet);
            const runResult = await this.options.runtime.runOnce({
              agentId: preferred.id,
              ...(effectiveModel ? { model: effectiveModel } : {}),
              ...(effectiveEffort ? { reasoningEffort: effectiveEffort } : {}),
              cwd: ctx.project.cwd,
              prompt: `${systemPrompt}\n\n${prompt}`,
              timeoutMs: 90_000,
              source: SUMMARY_SESSION_SOURCE,
              sourceId: ctx.project.id,
              ...(options.riskPolicy ? { riskPolicy: options.riskPolicy } : {}),
              archiveWhenDone: true
            });
            if (runResult.status !== 'completed' || !runResult.text.trim()) {
              throw new Error(runResult.error || `ACP Agent 总结未完成（${runResult.status}）`);
            }
            const parsed = projectSummaryPayloadSchema.safeParse(JSON.parse(stripMarkdownFence(runResult.text)));
            if (!parsed.success) throw new Error('ACP Agent 返回的看板 JSON 字段不合法');
            payload = parsed.data;
            source = 'acp';
            const usedModel = effectiveModel ?? preferred.model;
            const modelTag = usedModel
              ? `${usedModel}${effectiveEffort ? ` · ${effectiveEffort}` : ''}`
              : (effectiveEffort ?? '');
            modelUsed = `${preferred.name}${modelTag ? ` (${modelTag})` : ''}`;
            lastError = null;
          } catch (error) {
            lastError = error instanceof Error ? error.message : String(error);
          }
        }
      }
    }

    if (!payload) {
      payload = buildHeuristicSummary(ctx);
      source = 'heuristic';
      modelUsed = null;
    }

    const finishedAt = now();
    const finalRecord: ProjectSummaryRecord = {
      projectId: ctx.project.id,
      cwd: ctx.project.cwd,
      revision: nextRevision,
      status: lastError && source === 'heuristic' ? 'error' : 'idle',
      source,
      modelUsed,
      watermarkTaskUpdatedAt: ctx.watermarkTaskUpdatedAt,
      gitHeadSha: ctx.repoPulse.headSha ?? null,
      summary: payload,
      error: lastError && source === 'heuristic' ? lastError : null,
      generatedAt: finishedAt,
      createdAt: existing?.createdAt ?? finishedAt,
      updatedAt: finishedAt
    };
    await this.options.repos.projects.saveSummary?.(finalRecord);
    return finalRecord;
  }
}
