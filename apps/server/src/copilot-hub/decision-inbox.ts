import {
  BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
  BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
  BUILTIN_RICH_BLOCKS_PLUGIN_ID,
  DECISION_INBOX_HIGH_RISK_STALE_AFTER_TURNS,
  DECISION_INBOX_STALE_AFTER_TURNS,
  normalizeOutputPluginId,
  RuntimeError,
  type ConfirmActionSpec,
  type TaskRecord
} from '@agent-dock/agent-dock-shared';
import { isMainSystemTurnOrigin } from '../assistant/user-pause.js';
import type { OutputPluginService } from '../output-plugins/index.js';
import type { CopilotHubStore } from './store.js';
import type { DecisionInboxCard, DecisionInboxSnapshot } from './types.js';

/** 内部整理 / 交接轮次：既不计入主会话轮次，也不会向用户出卡。 */
const HIDDEN_ORIGINS = new Set(['maintenance', 'handoff']);

export interface DecisionInboxDeps {
  store: CopilotHubStore;
  outputPlugins: OutputPluginService;
  listTasks(sessionId: string): Promise<TaskRecord[]>;
  /** 卡片正文里提到的侧边便签是否已关闭（关联事件自动失效）。 */
  isAssistantTaskClosed?(taskId: string): boolean;
  /** 可选：把卡片挂到看板管家的 Workstream 上用于展示。 */
  resolveWorkstream?(card: { pluginId: string; instanceId: string; title: string; text: string }): { id: string; title: string } | undefined;
}

export function cardKind(pluginId: string): DecisionInboxCard['kind'] {
  if (pluginId === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID) return 'ask';
  if (pluginId === BUILTIN_CONFIRM_ACTION_PLUGIN_ID) return 'confirm';
  return 'declarative';
}

export function staleThreshold(card: Pick<DecisionInboxCard, 'kind' | 'risk'>): number {
  return card.kind === 'confirm' && card.risk === 'high'
    ? DECISION_INBOX_HIGH_RISK_STALE_AFTER_TURNS
    : DECISION_INBOX_STALE_AFTER_TURNS;
}

function normalizeTitle(title: string) {
  return title.replace(/\s+/g, '').toLowerCase();
}

/**
 * 决策收件箱：只聚合「尚未作答」的交互卡片。
 *
 * 真源是主会话每轮的终态文本（卡片协议要求 XML 位于回复最末尾）+ 幂等映射（已答/已跳过），
 * 本服务在每次读取时增量写入 `hub_inbox_cards` 索引，只额外持久化「手动跳过 / 自动失效」这类
 * 不会落到幂等映射里的状态。过时判断按主会话轮次距离（默认 N=6，高风险 2N），不用死时间 TTL。
 */
export class DecisionInboxService {
  constructor(private readonly deps: DecisionInboxDeps) {}

  async snapshot(sessionId: string): Promise<DecisionInboxSnapshot> {
    const trimmed = sessionId.trim();
    const tasks = await this.deps.listTasks(trimmed).catch(() => [] as TaskRecord[]);
    const registry = this.deps.outputPlugins.registry;
    const answered = new Set(
      (await this.deps.outputPlugins.listSessionInteractions(trimmed).catch(() => []))
        .map(item => `${normalizeOutputPluginId(item.pluginId)}:${item.instanceId}`)
    );
    const states = this.deps.store.listInboxStates(trimmed);

    let turn = 0;
    const found: Array<DecisionInboxCard & { text: string }> = [];
    for (const task of tasks) {
      const origin = task.origin?.trim();
      if (origin && HIDDEN_ORIGINS.has(origin)) continue;
      // 督办 / 定时 / 恢复等 daemon 自动轮次照常收卡，但不推进轮次：过时只看用户真正推进了几轮对话，
      // 否则侧边便签密集汇报时，刚出的卡几分钟就会被误判为「可能过时」。
      if (!isMainSystemTurnOrigin(origin)) turn += 1;
      const text = task.finalText ?? '';
      if (!text) continue;
      const parsed = registry.parseTrailingOutput(text);
      if (!parsed) continue;
      const plugin = registry.get(parsed.pluginId);
      if (!plugin?.capabilities.interactive || plugin.id === BUILTIN_RICH_BLOCKS_PLUGIN_ID) continue;
      const instanceId = plugin.getInstanceId(parsed.spec);
      if (!instanceId) continue;
      const pluginId = normalizeOutputPluginId(plugin.id);
      const title = plugin.getTitle?.(parsed.spec)?.trim() || plugin.name;
      const kind = cardKind(pluginId);
      const risk = kind === 'confirm' ? (parsed.spec as ConfirmActionSpec).risk : undefined;
      found.push({
        pluginId,
        instanceId,
        kind,
        title,
        taskId: task.id,
        turnIndex: turn,
        distance: 0,
        staleAfter: 0,
        ...(risk ? { risk } : {}),
        createdAt: task.updatedAt ?? task.createdAt,
        spec: parsed.spec,
        text: parsed.proseText
      });
    }
    const currentTurn = turn;

    const active: DecisionInboxCard[] = [];
    const possiblyStale: DecisionInboxCard[] = [];
    const invalidated: DecisionInboxSnapshot['invalidated'] = [];
    for (let index = 0; index < found.length; index++) {
      const card = found[index]!;
      const key = `${card.pluginId}:${card.instanceId}`;
      const stored = states.get(key);
      const isAnswered = answered.has(key);
      let state = isAnswered ? 'answered' : stored?.state ?? 'pending';
      let reason = stored?.reason;
      if (state === 'pending') {
        // 关联事件自动失效：同标题的更新卡片取代旧卡；卡片引用的侧边便签已关闭。
        const newer = found.slice(index + 1).find(other => normalizeTitle(other.title) === normalizeTitle(card.title));
        if (newer) {
          state = 'auto_invalidated';
          reason = `已被第 ${newer.turnIndex} 轮的同名新卡片取代`;
        } else if (this.deps.isAssistantTaskClosed) {
          const mentioned = [...new Set(`${card.title}\n${card.text}\n${JSON.stringify(card.spec)}`.match(/atask_[\w-]{6,}/g) ?? [])];
          const closed = mentioned.length > 0 && mentioned.every(id => this.deps.isAssistantTaskClosed!(id));
          if (closed) {
            state = 'auto_invalidated';
            reason = '关联的侧边便签已关闭';
          }
        }
      }
      this.deps.store.upsertInboxCard({
        sessionId: trimmed,
        pluginId: card.pluginId,
        instanceId: card.instanceId,
        taskId: card.taskId,
        turnIndex: card.turnIndex,
        title: card.title,
        ...(card.risk ? { risk: card.risk } : {}),
        state: state as 'pending',
        ...(reason ? { reason } : {})
      });
      if (state === 'auto_invalidated') {
        invalidated.push({ pluginId: card.pluginId, instanceId: card.instanceId, title: card.title, reason: reason ?? '' });
        continue;
      }
      if (state !== 'pending') continue;
      const distance = Math.max(0, currentTurn - card.turnIndex);
      const staleAfter = staleThreshold(card);
      const workstream = this.deps.resolveWorkstream?.({ pluginId: card.pluginId, instanceId: card.instanceId, title: card.title, text: card.text });
      const { text: _text, ...rest } = card;
      const view: DecisionInboxCard = {
        ...rest,
        distance,
        staleAfter,
        ...(workstream ? { workstreamId: workstream.id, workstreamTitle: workstream.title } : {})
      };
      if (distance >= staleAfter) possiblyStale.push(view);
      else active.push(view);
    }
    const order = (a: DecisionInboxCard, b: DecisionInboxCard) => {
      const riskRank = (card: DecisionInboxCard) => (card.kind === 'confirm' ? (card.risk === 'high' ? 0 : 1) : 2);
      return riskRank(a) - riskRank(b) || b.turnIndex - a.turnIndex;
    };
    active.sort(order);
    possiblyStale.sort((a, b) => b.turnIndex - a.turnIndex);
    return {
      sessionId: trimmed,
      currentTurn,
      staleAfterTurns: DECISION_INBOX_STALE_AFTER_TURNS,
      active,
      possiblyStale,
      invalidated: invalidated.slice(-10)
    };
  }

  /**
   * 手动跳过 / 标为过时：严格 0 Token、不触发任何 AI 轮次。
   * 询问卡走原生 skip（原对话流卡片同步显示「已跳过」）；其余卡片只从收件箱移出，原卡仍可就地作答。
   */
  async dismiss(sessionId: string, pluginId: string, instanceId: string, title?: string): Promise<{ dismissed: true }> {
    const canonicalId = normalizeOutputPluginId(pluginId);
    if (!sessionId.trim() || !canonicalId || !instanceId.trim()) {
      throw new RuntimeError('INVALID_DECISION_INBOX_DISMISS', 'sessionId、pluginId 与 instanceId 不能为空', 400);
    }
    if (canonicalId === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID) {
      await this.deps.outputPlugins.submitInteraction({
        pluginId: canonicalId,
        sessionId,
        instanceId,
        source: 'web',
        skip: true,
        ...(title ? { title } : {})
      });
    }
    this.deps.store.setInboxState(sessionId.trim(), canonicalId, instanceId.trim(), 'skipped', 'user_skipped');
    return { dismissed: true };
  }

  async restore(sessionId: string, pluginId: string, instanceId: string) {
    const canonicalId = normalizeOutputPluginId(pluginId);
    if (canonicalId === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID) {
      await this.deps.outputPlugins.revokeSubmittedInteraction(canonicalId, sessionId, instanceId).catch(() => false);
    }
    this.deps.store.setInboxState(sessionId.trim(), canonicalId, instanceId.trim(), 'pending');
    return { restored: true };
  }
}
