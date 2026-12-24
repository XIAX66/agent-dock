import type { AssistantTask } from '../api';
import type { RouteMode } from '../session-url';

export type TaskOpenMode = 'auto' | 'primary' | 'pane';

export type TaskOpenContext = {
  /** 当前主视图路由模式（root / main / home / session）。 */
  routeMode: RouteMode;
  /** 是否正处于任务看板 / 事项工作台视图。 */
  boardActive: boolean;
  /** 是否正处于项目总结看板视图。 */
  projectBoardActive: boolean;
  /** 当前左栏主会话 ID（位于看板/项目看板时可能仍保留上次会话 ID，首页下为空）。 */
  primarySessionId?: string;
  /** 当前活跃主会话（小猫）ID。 */
  mainSessionId?: string;
  /** 已退休的前任主会话 ID 列表：其名下便签回落到当前活跃主会话作为宿主左栏。 */
  ancestorSessionIds?: readonly string[];
  /** 当前已知会话 ID 索引（支持 Set 或 Map）；仅在 sessionsLoaded 为 true 时过滤不存在的宿主。 */
  knownSessionIds?: { readonly size: number; has(id: string): boolean };
  /** 会话列表是否已完成至少一次加载。 */
  sessionsLoaded?: boolean;
  /** 是否处于手机端单栏 Shell（无右侧 PaneHost）。 */
  isPhone?: boolean;
};

export type TaskOpenPlan =
  | { action: 'highlight-note'; taskId: string }
  | { action: 'open-primary'; sessionId: string }
  | {
      action: 'open-in-pane';
      hostSessionId: string;
      targetSessionId: string;
      /** 是否需要先切回宿主/主会话作为左栏（离开看板/项目看板/首页，或当前正处于目标侧边会话本身）。 */
      switchHost: boolean;
      /** 宿主左栏是否为当前活跃主会话（决定走 `/main` 还是 `/sessions/:id` 路由）。 */
      hostIsMain: boolean;
    };

function isUsableHostSession(
  candidate: string | undefined,
  targetSessionId: string,
  ctx: Pick<TaskOpenContext, 'mainSessionId' | 'knownSessionIds' | 'sessionsLoaded'>
): candidate is string {
  if (!candidate || candidate === targetSessionId) return false;
  if (candidate === ctx.mainSessionId) return true;
  if (ctx.sessionsLoaded && ctx.knownSessionIds && ctx.knownSessionIds.size > 0) {
    return ctx.knownSessionIds.has(candidate);
  }
  return true;
}

/**
 * 决策从便签打开目标侧边会话的路由方案（纯函数，便于单测）：
 * - 便签尚未绑定会话：回退到抽屉定位该便签；
 * - `primary` 或手机单栏 Shell：直接整页切换主视图进入目标会话；
 * - `pane`（侧边打开）：
 *   1. 当前正在主会话或其他会话视图（非目标会话本身）时，留在当前左栏并直接在右侧副屏打开目标会话；
 *   2. 当前位于看板 / 项目看板 / 首页，或恰好正处于目标侧边会话本身时，切回对应宿主会话（SuperAgent 派发者或主会话）作为左栏，同时在右侧副屏打开目标会话；
 *   3. 即使会话列表尚未刷新出目标会话，也照常返回 `open-in-pane`，由上层触发刷新并挂载加载占位，避免误跳转或点击无反应；
 *   4. 若全站不存在任何可用的其他宿主会话，优雅回退为 `open-primary`；
 * - `auto`（归档区等默认入口）：当前正在查看主会话时走右侧副屏，其余直接切换主视图。
 */
export function resolveTaskOpenPlan(
  task: Pick<AssistantTask, 'id' | 'sessionId' | 'ownerSessionId'>,
  where: TaskOpenMode,
  ctx: TaskOpenContext
): TaskOpenPlan {
  if (!task.sessionId) {
    return { action: 'highlight-note', taskId: task.id };
  }

  const targetSessionId = task.sessionId;
  if (where === 'primary' || ctx.isPhone) {
    return { action: 'open-primary', sessionId: targetSessionId };
  }

  const occludedByBoard = ctx.boardActive || ctx.projectBoardActive;
  const inSessionView = !occludedByBoard && Boolean(ctx.primarySessionId);
  const viewingMain = !occludedByBoard && (
    ctx.routeMode === 'main'
    || (Boolean(ctx.primarySessionId) && ctx.primarySessionId === ctx.mainSessionId)
  );

  if (where === 'auto') {
    const autoHost = ctx.primarySessionId ?? ctx.mainSessionId;
    if (viewingMain && autoHost && autoHost !== targetSessionId) {
      return {
        action: 'open-in-pane',
        hostSessionId: autoHost,
        targetSessionId,
        switchHost: !ctx.primarySessionId,
        hostIsMain: Boolean(ctx.mainSessionId && autoHost === ctx.mainSessionId)
      };
    }
    return { action: 'open-primary', sessionId: targetSessionId };
  }

  // where === 'pane'
  if (inSessionView && ctx.primarySessionId && ctx.primarySessionId !== targetSessionId) {
    return {
      action: 'open-in-pane',
      hostSessionId: ctx.primarySessionId,
      targetSessionId,
      switchHost: false,
      hostIsMain: Boolean(ctx.mainSessionId && ctx.primarySessionId === ctx.mainSessionId)
    };
  }

  const ownerIsRetiredMain = Boolean(
    task.ownerSessionId
    && ctx.mainSessionId
    && ctx.ancestorSessionIds?.includes(task.ownerSessionId)
  );

  const candidates: Array<string | undefined> = [
    ownerIsRetiredMain ? undefined : task.ownerSessionId,
    ctx.mainSessionId,
    ownerIsRetiredMain ? task.ownerSessionId : undefined,
    ctx.primarySessionId
  ];

  const hostSessionId = candidates.find(candidate => isUsableHostSession(candidate, targetSessionId, ctx));
  if (!hostSessionId) {
    return { action: 'open-primary', sessionId: targetSessionId };
  }

  return {
    action: 'open-in-pane',
    hostSessionId,
    targetSessionId,
    switchHost: true,
    hostIsMain: Boolean(ctx.mainSessionId && hostSessionId === ctx.mainSessionId)
  };
}
