import { execFile } from 'node:child_process';
import { isReversibleStewardLog, now, RuntimeError } from '@agent-dock/agent-dock-shared';
import type { AssistantTask } from '../assistant/types.js';
import type { CopilotHubStore } from './store.js';
import type {
  DecisionInboxCard,
  StewardLogDiff,
  StewardLogEntry,
  StewardState,
  StewardTriggerMode,
  WorkstreamBall,
  WorkstreamDeliverable,
  WorkstreamRecord,
  WorkstreamTaskView,
  WorkstreamView,
  WorkstreamsSnapshot
} from './types.js';

const STATE_KEY = 'steward.state';
const IGNORED_KEY = 'steward.ignored_tasks';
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
const MAX_LLM_PER_SYNC = 4;
/** 疑似一次性杂活在运行中先不建事项；超过这个时长还没结束，说明不是随手一问，照常建事项。 */
const EPHEMERAL_GRACE_MS = 10 * 60_000;

/** 一次性杂活识别：纯问答 / 翻译 / 汇率 / 概念解释，且没有落下任何分支产物。 */
const EPHEMERAL_TITLE_RE = /(多少钱|汇率|换算|是什么|什么意思|解释一下|翻译|查一下|查下|几点|天气|what is|translate|convert|how much)/i;

interface PersistedStewardState {
  generation: number;
  rounds: number;
  tokens: number;
  callsToday: number;
  callsDay: string;
  lastSyncAt?: string;
  mode: StewardTriggerMode;
}

export interface GitInfo {
  repoRoot: string;
  branch: string;
  defaultBranch: string;
  ahead: number;
}

export type GitProbe = (cwd: string) => Promise<GitInfo | undefined>;

export interface StewardLlm {
  /** 未配置轻量端点时返回 undefined，管家回退到确定性规则引擎。 */
  model(): Promise<string | undefined>;
  run(input: { prompt: string; systemPrompt: string; maxTokens: number; timeoutMs: number }): Promise<{ text: string }>;
}

export interface BoardStewardDeps {
  store: CopilotHubStore;
  listTasks(): AssistantTask[];
  mainSessionId(): string | undefined;
  pendingCards(sessionId: string): Promise<DecisionInboxCard[]>;
  llm?: StewardLlm;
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

/**
 * 独立「看板管家」：受约束的后台梳理服务。
 *
 * - 只读：侧边便签状态、主会话未答决策卡、本地 worktree 的未合入分支（`git rev-list`，只读）；
 * - 只写：Workstream 真相表、关联映射、审计日志（全部可撤销）；
 * - 绝不改代码、绝不派活、绝不代答卡片、绝不把事项标为完结——最多提议「可以收尾」，完结权永远在用户手里；
 * - 换代只是把推理引擎的滚动上下文清零，状态全部从 SQLite 重载，因此零失忆、不打断用户。
 */
export class BoardStewardService {
  private syncing = false;
  private resyncRequested = false;
  private milestoneTimer: NodeJS.Timeout | undefined;
  private chatterTimer: NodeJS.Timeout | undefined;
  private periodicTimer: NodeJS.Timeout | undefined;
  private stopped = false;
  private readonly git: GitProbe;
  private readonly llmFingerprints = new Map<string, string>();

  constructor(private readonly deps: BoardStewardDeps) {
    this.git = deps.git ?? defaultGitProbe;
  }

  start() {
    this.stopped = false;
    this.schedulePeriodic();
    setTimeout(() => { if (!this.stopped) void this.sync('startup'); }, 4_000).unref?.();
  }

  stop() {
    this.stopped = true;
    for (const timer of [this.milestoneTimer, this.chatterTimer, this.periodicTimer]) if (timer) clearTimeout(timer);
  }

  private readState(): PersistedStewardState {
    const stored = this.deps.store.getJson<Partial<PersistedStewardState>>(STATE_KEY, {});
    return {
      generation: stored.generation ?? 1,
      rounds: stored.rounds ?? 0,
      tokens: stored.tokens ?? 0,
      callsToday: stored.callsDay === today() ? stored.callsToday ?? 0 : 0,
      callsDay: today(),
      ...(stored.lastSyncAt ? { lastSyncAt: stored.lastSyncAt } : {}),
      mode: stored.mode ?? 'hybrid'
    };
  }

  private writeState(state: PersistedStewardState) {
    this.deps.store.setJson(STATE_KEY, state);
  }

  private schedulePeriodic() {
    if (this.periodicTimer) clearTimeout(this.periodicTimer);
    this.periodicTimer = setTimeout(() => {
      const mode = this.readState().mode;
      if (!this.stopped && (mode === 'hybrid' || mode === 'periodic_batch')) void this.sync('periodic');
      if (!this.stopped) this.schedulePeriodic();
    }, PERIODIC_MS);
    this.periodicTimer.unref?.();
  }

  /**
   * 混合触发：里程碑事件（验收 / 拍板 / 关闭）防抖 8s；普通活动累积 3 分钟合并窗口；
   * 运行中到达的新事件自动合入下一批（单飞，不重入）。
   */
  notifyActivity(milestone: boolean) {
    if (this.stopped) return;
    const mode = this.readState().mode;
    if (mode === 'manual_only' || mode === 'periodic_batch') return;
    if (milestone || mode === 'event_debounced') {
      if (this.milestoneTimer) clearTimeout(this.milestoneTimer);
      this.milestoneTimer = setTimeout(() => { this.milestoneTimer = undefined; void this.sync('event'); }, MILESTONE_DEBOUNCE_MS);
      this.milestoneTimer.unref?.();
      return;
    }
    if (this.chatterTimer) return;
    this.chatterTimer = setTimeout(() => { this.chatterTimer = undefined; void this.sync('event'); }, CHATTER_WINDOW_MS);
    this.chatterTimer.unref?.();
  }

  private log(entry: Omit<StewardLogEntry, 'id' | 'createdAt' | 'generation'> & { generation?: number }) {
    return this.deps.store.addLog({ generation: entry.generation ?? this.readState().generation, ...entry });
  }

  private changed() {
    try { this.deps.onChanged?.(); } catch { /* 推送失败不影响梳理 */ }
  }

  private isEphemeral(task: AssistantTask, git: GitInfo | undefined): boolean {
    if (git && git.branch !== git.defaultBranch) return false;
    if (task.state !== 'closed') return false;
    return EPHEMERAL_TITLE_RE.test(`${task.title} ${task.stageTitle ?? ''}`);
  }

  /** 看起来像一次性问答、且还在跑的便签：先观望，等它结束再判断要不要建事项（梳理通常发生在便签刚开工时）。 */
  private shouldDefer(task: AssistantTask, git: GitInfo | undefined): boolean {
    if (git && git.branch !== git.defaultBranch) return false;
    if (task.state === 'closed') return false;
    if (!EPHEMERAL_TITLE_RE.test(`${task.title} ${task.stageTitle ?? ''}`)) return false;
    return Date.now() - Date.parse(task.createdAt) < EPHEMERAL_GRACE_MS;
  }

  async sync(trigger: 'event' | 'periodic' | 'manual' | 'startup' = 'manual'): Promise<WorkstreamsSnapshot> {
    if (this.syncing) {
      this.resyncRequested = true;
      return this.snapshot();
    }
    this.syncing = true;
    this.changed();
    try {
      await this.runSync(trigger);
    } catch (error) {
      this.deps.log?.warn(`看板管家梳理失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.syncing = false;
      this.changed();
      if (this.resyncRequested && !this.stopped) {
        this.resyncRequested = false;
        setTimeout(() => { void this.sync('event'); }, 1_000).unref?.();
      }
    }
    return this.snapshot();
  }

  private async runSync(trigger: string) {
    const store = this.deps.store;
    const state = this.readState();
    const tasks = this.deps.listTasks()
      .filter(task => !task.archivedAt && !(task.plan && task.state === 'review'))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const taskById = new Map(tasks.map(task => [task.id, task]));
    const ignored = new Set(store.getJson<string[]>(IGNORED_KEY, []));
    const rejected = new Set(store.getJson<string[]>(REJECTED_KEY, []));
    const gitCache = new Map<string, Promise<GitInfo | undefined>>();
    const probe = (cwd?: string) => {
      if (!cwd) return Promise.resolve(undefined);
      let pending = gitCache.get(cwd);
      if (!pending) { pending = this.git(cwd).catch(() => undefined); gitCache.set(cwd, pending); }
      return pending;
    };

    let considered = 0;
    // 1. 归并新便签：同分支 → 同事项；否则按标题相似度挂到已有事项；都不命中才新建。
    const linkedTaskIds = new Set(store.listLinks().filter(link => link.entityKind === 'task').map(link => link.entityId));
    for (const task of tasks) {
      if (linkedTaskIds.has(task.id) || ignored.has(task.id)) continue;
      considered += 1;
      const git = await probe(task.cwd);
      if (this.shouldDefer(task, git)) continue;
      if (this.isEphemeral(task, git)) {
        ignored.add(task.id);
        this.log({
          action: 'ignore_ephemeral',
          summary: `「${shortTitle(taskTitle(task), 40)}」是一次性问答，没有建事项。`,
          actor: 'steward',
          diff: { type: 'ignore', taskId: task.id, title: taskTitle(task) }
        });
        continue;
      }
      const groupKey = git && git.branch !== git.defaultBranch ? `branch:${git.repoRoot}#${git.branch}` : undefined;
      const open = store.listWorkstreams().filter(ws => ws.status === 'open');
      let target = groupKey ? open.find(ws => ws.groupKey === groupKey && !rejected.has(`${task.id}->${ws.id}`)) : undefined;
      if (!target) {
        let best: { ws: WorkstreamRecord; score: number } | undefined;
        for (const ws of open) {
          if (rejected.has(`${task.id}->${ws.id}`)) continue;
          if (groupKey && ws.groupKey && ws.groupKey !== groupKey) continue;
          const titles = [ws.title, ...store.listLinks(ws.id).map(link => taskById.get(link.entityId)).filter(Boolean).map(t => taskTitle(t!))];
          const score = Math.max(...titles.map(title => similarity(taskTitle(task), title)));
          if (score >= SIMILARITY_THRESHOLD && (!best || score > best.score)) best = { ws, score };
        }
        target = best?.ws;
      }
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
    store.setJson(IGNORED_KEY, [...ignored].slice(-2_000));

    // 2. 重算每个事项的球权 / 动态阶段 / 交付物 / 直连卡片。
    const mainId = this.deps.mainSessionId();
    const cards = mainId ? await this.deps.pendingCards(mainId).catch(() => []) : [];
    const llmModel = this.deps.llm ? await this.deps.llm.model().catch(() => undefined) : undefined;
    let llmCalls = 0;
    let llmTokens = 0;
    const prefs = store.listPrefs().slice(0, 15).map(pref => pref.text);
    const cardTitles = store.getJson<Record<string, string>>(CARD_TITLES_KEY, {});

    for (const ws of store.listWorkstreams().filter(item => item.status === 'open')) {
      const wsTasks = store.listLinks(ws.id)
        .filter(link => link.entityKind === 'task')
        .map(link => taskById.get(link.entityId))
        .filter((task): task is AssistantTask => Boolean(task));
      const branchTask = wsTasks.find(task => task.cwd);
      const git = branchTask ? await probe(branchTask.cwd) : ws.cwd ? await probe(ws.cwd) : undefined;
      const onBranch = Boolean(git && git.branch !== git.defaultBranch);
      const unmerged = Boolean(onBranch && git && git.ahead > 0);
      const ids = new Set(wsTasks.map(task => task.id));
      const titles = [ws.title, ...wsTasks.map(taskTitle)];
      const linkedCards = cards.filter(card => {
        const text = `${card.title}\n${JSON.stringify(card.spec)}`;
        if ((text.match(/atask_[\w-]{6,}/g) ?? []).some(id => ids.has(id))) return true;
        return titles.some(title => cardMatches(card.title, title, CARD_SIMILARITY_THRESHOLD));
      });

      const running = wsTasks.filter(task => task.state === 'running');
      const review = wsTasks.filter(task => task.state === 'review');
      const blocked = wsTasks.filter(task => stoppedReason(task));
      const needsUser = wsTasks.filter(task => task.state === 'needs_user' && !stoppedReason(task));
      const closed = wsTasks.filter(task => task.state === 'closed');
      const accepted = closed.filter(task => task.outcome === 'accepted');
      const trail = onBranch ? ['方案对齐', '执行', '验收', `合入 ${git!.defaultBranch}`] : ['方案对齐', '执行', '验收', '收尾'];

      let ball: WorkstreamBall;
      let stageIndex: number;
      let nextAction = '';
      if (blocked.length) {
        ball = 'blocked';
        stageIndex = 1;
        nextAction = `「${shortTitle(taskTitle(blocked[0]!), 30)}」${stoppedReason(blocked[0]!)}，去看看原因`;
      } else if (linkedCards.length) {
        ball = 'user_decision';
        stageIndex = running.length ? 1 : 2;
        nextAction = `答复「${shortTitle(linkedCards[0]!.title, 30)}」`;
      } else if (needsUser.length) {
        ball = 'user_decision';
        stageIndex = 1;
        nextAction = needsUser[0]!.lastStopReason === 'user_stopped'
          ? `你停下了「${shortTitle(taskTitle(needsUser[0]!), 30)}」，决定是否继续`
          : `处理「${shortTitle(taskTitle(needsUser[0]!), 30)}」的提问`;
      } else if (review.length) {
        ball = 'user_review_merge';
        stageIndex = 2;
        nextAction = `验收「${shortTitle(taskTitle(review[0]!), 30)}」`;
      } else if (running.length) {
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
      const latest = [...wsTasks].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      const lastActivityAt = latest?.updatedAt ?? ws.lastActivityAt;
      const counts = [
        running.length ? `${running.length} 个进行中` : '',
        review.length ? `${review.length} 个待验收` : '',
        accepted.length ? `${accepted.length} 个已验收` : ''
      ].filter(Boolean).join('，');
      let progress = latest
        ? `${latest.state === 'running' ? '正在推进' : latest.state === 'closed' ? '最近完成' : '最近更新'}「${shortTitle(taskTitle(latest), 36)}」${counts ? `；${counts}` : ''}${unmerged ? `；${git!.branch} 还有 ${git!.ahead} 个提交未合入 ${git!.defaultBranch}` : ''}。`
        : ws.progress;
      const deliverables: WorkstreamDeliverable[] = onBranch
        ? [{
            kind: 'branch',
            label: git!.branch,
            meta: unmerged ? `+${git!.ahead} · 未合入 ${git!.defaultBranch}` : `已合入 ${git!.defaultBranch}`,
            unmerged,
            aheadCount: git!.ahead,
            ...(branchTask?.cwd ? { path: branchTask.cwd } : {})
          }]
        : [];
      const userTurn = ball === 'user_decision' || ball === 'user_review_merge' || ball === 'blocked';
      const stalledSince = userTurn && Date.now() - Date.parse(lastActivityAt) > STALL_MS ? lastActivityAt : undefined;

      // 轻量 LLM 只在事项指纹变化时重写「人话真进展 / 下一步」，并遵守用户持久偏好。
      const fingerprint = JSON.stringify([ball, stageIndex, wsTasks.map(task => `${task.id}:${task.state}:${task.updatedAt}`), linkedCards.map(card => card.instanceId)]);
      if (llmModel && this.deps.llm && llmCalls < MAX_LLM_PER_SYNC && state.callsToday + llmCalls < DAILY_BUDGET
        && this.llmFingerprints.get(ws.id) !== fingerprint && wsTasks.length) {
        const prompt = JSON.stringify({
          事项: ws.title,
          球在谁脚下: ball,
          阶段: stage,
          执行便签: wsTasks.map(task => ({ 标题: taskTitle(task), 状态: task.state, 结果: task.outcome ?? '' })),
          未答拍板卡: linkedCards.map(card => card.title),
          分支: onBranch ? `${git!.branch}（${unmerged ? `未合入，领先 ${git!.ahead}` : '已合入'}）` : '',
          用户纠偏偏好: prefs
        });
        llmCalls += 1;
        llmTokens += Math.ceil(prompt.length / 2);
        try {
          const result = await this.deps.llm.run({
            systemPrompt: '你是 AgentDock 的看板管家，只负责把一个事项的现状写成给人看的一句话。只输出 JSON：{"progress":"不超过60字的人话真进展","next":"不超过40字、用户可直接执行的下一步；AI 推进中时为空字符串"}。禁止照抄工具日志，禁止宣布完结。',
            prompt,
            maxTokens: 240,
            timeoutMs: 15_000
          });
          const json = /\{[\s\S]*\}/.exec(result.text)?.[0];
          const parsed = json ? JSON.parse(json) as { progress?: unknown; next?: unknown } : undefined;
          if (typeof parsed?.progress === 'string' && parsed.progress.trim()) progress = shortTitle(parsed.progress, 80);
          if (typeof parsed?.next === 'string' && userTurn && parsed.next.trim()) nextAction = shortTitle(parsed.next, 60);
          this.llmFingerprints.set(ws.id, fingerprint);
        } catch (error) {
          this.deps.log?.warn(`看板管家轻量模型调用失败，回退规则引擎：${error instanceof Error ? error.message : String(error)}`);
        }
      } else if (this.llmFingerprints.get(ws.id) === fingerprint) {
        progress = ws.progress || progress;
        if (userTurn && ws.nextAction) nextAction = ws.nextAction;
      }

      const next: WorkstreamRecord = {
        ...ws,
        ball,
        stage,
        stageTrail: trail,
        stageIndex,
        progress,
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
          ? '所有执行便签都已结束，提议完结——完结要等你确认。'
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

    // 3. 滚动上下文记账与零失忆静默换代。
    state.rounds += 1;
    state.tokens += considered * 40 + llmTokens + 120;
    state.callsToday += llmCalls;
    state.lastSyncAt = now();
    this.writeState(state);
    if (state.rounds >= MAX_ROUNDS || this.contextPercent(state) >= REGEN_CONTEXT_PERCENT) {
      this.regenerate('auto');
    }
    void trigger;
  }

  private contextPercent(state: PersistedStewardState) {
    return Math.min(100, Math.round((state.tokens / CONTEXT_TOKEN_BUDGET) * 100));
  }

  /** 静默换代：旧代退休，新代只从 SQLite 真源重载事项清单与纠偏偏好，不弹仪式、不打断用户。 */
  regenerate(reason: 'auto' | 'manual' = 'manual') {
    const state = this.readState();
    const open = this.deps.store.listWorkstreams().filter(ws => ws.status === 'open').length;
    const prefs = this.deps.store.listPrefs().length;
    const from = state.generation;
    state.generation += 1;
    state.rounds = 0;
    state.tokens = open * 60 + prefs * 30;
    this.writeState(state);
    this.llmFingerprints.clear();
    this.log({
      generation: state.generation,
      action: 'regenerate',
      summary: `Gen ${from} → Gen ${state.generation}${reason === 'auto' ? '（上下文达到阈值）' : ''}：从 SQLite 重载 ${open} 个事项与 ${prefs} 条偏好，没有打断你。`,
      actor: reason === 'manual' ? 'user' : 'steward'
    });
    this.changed();
    return this.snapshot();
  }

  setMode(mode: StewardTriggerMode) {
    const state = this.readState();
    state.mode = mode;
    this.writeState(state);
    this.changed();
    return this.snapshot();
  }

  addPreference(text: string) {
    const clean = text.trim().slice(0, 400);
    if (!clean) throw new RuntimeError('EMPTY_STEWARD_PREFERENCE', '纠偏内容不能为空', 400);
    const pref = this.deps.store.addPref(clean);
    this.log({ action: 'correction', summary: `「${clean}」已写入持久偏好，换代后继续遵守。`, actor: 'user' });
    this.llmFingerprints.clear();
    this.changed();
    this.notifyActivity(true);
    return pref;
  }

  deletePreference(id: string) {
    if (!this.deps.store.deletePref(id)) throw new RuntimeError('STEWARD_PREFERENCE_NOT_FOUND', '偏好不存在', 404);
    this.changed();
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

  /** 真实撤销 / 恢复：按审计日志里的 diff 回放，并记住用户拒绝的归并，避免下次梳理又挂回去。 */
  toggleLog(id: string) {
    const entry = this.deps.store.getLog(id);
    if (!entry) throw new RuntimeError('STEWARD_LOG_NOT_FOUND', '日志不存在', 404);
    if (!entry.diff || !isReversibleStewardLog(entry)) throw new RuntimeError('STEWARD_LOG_NOT_REVERSIBLE', '这条记录不可撤销', 400);
    const undo = !entry.revertedAt;
    const store = this.deps.store;
    const diff: StewardLogDiff = entry.diff;
    if (diff.type === 'fields') {
      const ws = this.requireWorkstream(diff.workstreamId);
      store.saveWorkstream(applyFields(ws, undo ? diff.before : diff.after));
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
      const ignored = new Set(store.getJson<string[]>(IGNORED_KEY, []));
      const restored = store.getJson<Record<string, string>>(IGNORE_RESTORE_KEY, {})[entry.id];
      if (undo) {
        ignored.delete(diff.taskId);
        let wsId = diff.workstreamId ?? restored;
        if (wsId && store.getWorkstream(wsId)) {
          store.saveWorkstream({ ...store.getWorkstream(wsId)!, status: 'open' });
        } else {
          const ws = store.createWorkstream({ title: shortTitle(diff.title), ball: 'ready_to_close', stage: '建议完结', progress: '一次性问答，由你决定是否保留。', nextAction: '确认没有遗留，就可以完结' });
          store.addLink({ workstreamId: ws.id, entityKind: 'task', entityId: diff.taskId, role: 'primary', linkedBy: 'user' });
          wsId = ws.id;
        }
        store.setJson(IGNORED_KEY, [...ignored]);
        store.setLogReverted(id, true);
        // 记下新事项 ID，供「恢复」时再收起。
        this.rewriteIgnoreDiff(entry, wsId);
        this.changed();
        this.notifyActivity(true);
        return this.snapshot();
      }
      ignored.add(diff.taskId);
      const restoreId = diff.workstreamId ?? restored;
      if (restoreId) {
        const ws = store.getWorkstream(restoreId);
        if (ws) store.saveWorkstream({ ...ws, status: 'dismissed' });
      }
      store.setJson(IGNORED_KEY, [...ignored]);
    }
    store.setLogReverted(id, undo);
    this.changed();
    // 归并关系变了，球权 / 下一步 / 直连卡片要按新的归属重新推导。
    this.notifyActivity(true);
    return this.snapshot();
  }

  private rewriteIgnoreDiff(entry: StewardLogEntry, workstreamId?: string) {
    if (!workstreamId || entry.diff?.type !== 'ignore') return;
    // 日志只追加不改写：单独记录「撤销忽略时新建的事项」，供「恢复」时再收起。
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
        const wsTasks: WorkstreamTaskView[] = links
          .filter(link => link.workstreamId === ws.id && link.entityKind === 'task')
          .map(link => tasks.get(link.entityId))
          .filter((task): task is AssistantTask => Boolean(task))
          .map(task => ({
            id: task.id,
            title: taskTitle(task),
            state: task.state,
            ...(task.outcome ? { outcome: task.outcome } : {}),
            ...(task.state === 'needs_user' && task.lastStopReason ? { stopReason: task.lastStopReason } : {}),
            ...(task.agentId ? { agentId: task.agentId } : {}),
            ...(task.sessionId ? { sessionId: task.sessionId } : {}),
            updatedAt: task.updatedAt
          }));
        return {
          ...ws,
          tasks: wsTasks,
          pendingCards: ws.cardIds.map(key => ({ ...splitCardKey(key), title: cardTitles[key] ?? '' }))
        };
      });
    const logs = store.listLogs(60).map(entry => (entry.diff?.type === 'ignore' && restore[entry.id]
      ? { ...entry, diff: { ...entry.diff, workstreamId: restore[entry.id] } }
      : entry));
    const steward: StewardState = {
      generation: state.generation,
      model: 'rules',
      llm: false,
      rounds: state.rounds,
      maxRounds: MAX_ROUNDS,
      contextPercent: this.contextPercent(state),
      callsToday: state.callsToday,
      dailyBudget: DAILY_BUDGET,
      mode: state.mode,
      syncing: this.syncing,
      ...(state.lastSyncAt ? { lastSyncAt: state.lastSyncAt } : {})
    };
    return { workstreams, steward, prefs: store.listPrefs(), logs };
  }

  async snapshotWithModel(): Promise<WorkstreamsSnapshot> {
    const snap = this.snapshot();
    const model = this.deps.llm ? await this.deps.llm.model().catch(() => undefined) : undefined;
    return { ...snap, steward: { ...snap.steward, model: model ?? 'rules', llm: Boolean(model) } };
  }
}

/** cardIds 形如 `builtin:ask-user-question:<instanceId>`：插件 ID 自带冒号，按已知前缀拆分。 */
export function splitCardKey(key: string): { pluginId: string; instanceId: string; title: string } {
  for (const prefix of ['builtin:ask-user-question', 'builtin:confirm-action']) {
    if (key.startsWith(`${prefix}:`)) return { pluginId: prefix, instanceId: key.slice(prefix.length + 1), title: '' };
  }
  const index = key.lastIndexOf(':');
  return index > 0 ? { pluginId: key.slice(0, index), instanceId: key.slice(index + 1), title: '' } : { pluginId: key, instanceId: '', title: '' };
}
