import { tShared, type Locale, type Session } from '@agent-dock/agent-dock-shared';
import type { AssistantTask } from '../assistant/types.js';
import { getActiveServerLocale } from '../locale-service.js';
import { LARK_COMPACT_FOOTER_ELEMENT_ID } from './card-layout.js';

export const LARK_RUNNING_TASKS_ELEMENT_ID = 'assistant_running_tasks';
/** 超过 2 个（>= 3）并行在途任务默认收起，2 个及以下默认展开。 */
export const LARK_RUNNING_TASKS_COLLAPSE_THRESHOLD = 2;
/** 极端大并发时的列表展示上限，避免单卡超出飞书 24KB 安全限额；标题仍展示准确总数。 */
export const LARK_RUNNING_TASKS_MAX_VISIBLE = 30;
export const LARK_RUNNING_TASKS_TITLE_MAX_LENGTH = 80;

export interface LarkRunningTask {
  id?: string;
  title: string;
  sessionId?: string;
}

export type LarkRunningTasksProvider = (
  sessionId: string | undefined,
  hint?: { sessionSource?: string }
) => readonly LarkRunningTask[] | Promise<readonly LarkRunningTask[]>;

export interface MainSessionRunningTasksProviderOptions {
  listTasks: () =>
    | readonly Pick<AssistantTask, 'id' | 'title' | 'stageTitle' | 'state' | 'sessionId' | 'ownerSessionId' | 'archivedAt'>[]
    | Promise<readonly Pick<AssistantTask, 'id' | 'title' | 'stageTitle' | 'state' | 'sessionId' | 'ownerSessionId' | 'archivedAt'>[]>;
  getMainSessionId?: () => string | undefined;
  getSession?: (
    sessionId: string
  ) =>
    | Pick<Session, 'id' | 'source' | 'orchestratorMode'>
    | undefined
    | Promise<Pick<Session, 'id' | 'source' | 'orchestratorMode'> | undefined>;
  /** 可选快速判断：用于已关闭 SuperAgent 模式但仍有在途子任务的会话继续展示运行面板。 */
  hasOwnedRunningTasks?: (sessionId: string) => boolean | Promise<boolean>;
}

/**
 * 严格校验并规范化用于拼装飞书任务超链接的 Web 基础地址：
 * - 仅接受合法的 `http:` / `https:` URL；
 * - 拒绝携带 `username`/`password` 的 URL；
 * - 剥离任何 query（如 `?t=` 令牌）与 hash，并去掉末尾多余斜杠。
 */
export function normalizeSafeRunningTaskBaseUrl(raw?: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  if (!parsed.hostname || parsed.username || parsed.password) return undefined;
  const pathname = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
  return `${parsed.protocol}//${parsed.host}${pathname}`;
}

/**
 * 拼装指向 `/sessions/<sessionId>` 的安全超链接：
 * - 绝不附带 `?t=` 访问令牌或任何凭证；
 * - 对 `sessionId` 做 URL 编码并额外编码 `(` / `)`，确保不破坏 Markdown 链接语法；
 * - 无合法 http(s) 基础地址或无 sessionId 时返回 undefined，由上层优雅降级为纯文本标题。
 */
export function buildRunningTaskSessionUrl(
  webBaseUrl?: string,
  sessionId?: string
): string | undefined {
  const base = normalizeSafeRunningTaskBaseUrl(webBaseUrl);
  const sid = sessionId?.trim();
  if (!base || !sid) return undefined;
  const encodedSessionId = encodeURIComponent(sid)
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29');
  return `${base}/sessions/${encodedSessionId}`;
}

function truncateSurrogateSafe(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  let cut = Math.max(1, maxLength - 1);
  const prevCode = text.charCodeAt(cut - 1);
  if (prevCode >= 0xd800 && prevCode <= 0xdbff && cut > 1) cut -= 1;
  return `${text.slice(0, cut).trimEnd()}…`;
}

/**
 * 规范化并转义任务标题，确保作为飞书 Schema 2.0 Markdown 链接文案或纯文本时 100% 安全合法：
 * - 合并换行与多余空白；
 * - 按字符上限做代理对安全截断；
 * - 转义 HTML/飞书标签字符（`&` `<` `>`）及 Markdown 链接/行内特殊字符（`\` `` ` `` `*` `_` `[` `]` `(` `)` `~` `|`）。
 */
export function formatRunningTaskTitle(
  rawTitle: string | undefined,
  locale: Locale = getActiveServerLocale(),
  maxLength = LARK_RUNNING_TASKS_TITLE_MAX_LENGTH
): string {
  const compact = String(rawTitle ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const base = compact || tShared(locale, 'lark.card.runningTasks.untitled');
  const bounded = truncateSurrogateSafe(base, maxLength);
  return bounded
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(/([\\`*_[\]()~|])/g, '\\$1');
}

/**
 * 构造主会话飞书卡片的「当前在途进行中任务」Schema 2.0 区块：
 * - 0 个任务：返回 undefined，完全不渲染；
 * - 1~2 个任务：返回 `collapsible_panel` 且 `expanded: true`（默认展开），每行展示超链接 + 标题；
 * - >= 3 个任务：返回 `collapsible_panel` 且 `expanded: false`（默认收起），折叠栏标题展示「x 个任务执行中」。
 */
export function buildLarkRunningTasksElement(
  tasks: readonly LarkRunningTask[] | undefined,
  options: { webBaseUrl?: string; locale?: Locale } = {}
): Record<string, unknown> | undefined {
  if (!Array.isArray(tasks) || tasks.length === 0) return undefined;
  const validTasks = tasks.filter(
    (item): item is LarkRunningTask => Boolean(item && typeof item === 'object')
  );
  if (validTasks.length === 0) return undefined;

  const locale = options.locale ?? getActiveServerLocale();
  const totalCount = validTasks.length;
  const expanded = totalCount <= LARK_RUNNING_TASKS_COLLAPSE_THRESHOLD;
  const headerText = tShared(locale, 'lark.card.runningTasks.header', { count: totalCount });

  const visible = validTasks.slice(0, LARK_RUNNING_TASKS_MAX_VISIBLE);
  const lines = visible.map(task => {
    const safeTitle = formatRunningTaskTitle(task.title, locale);
    const url = buildRunningTaskSessionUrl(options.webBaseUrl, task.sessionId);
    return url ? `• [${safeTitle}](${url})` : `• ${safeTitle}`;
  });
  if (totalCount > visible.length) {
    lines.push(`<font color='grey'>${tShared(locale, 'lark.card.runningTasks.overflow', { count: totalCount })}</font>`);
  }

  return {
    tag: 'collapsible_panel',
    element_id: LARK_RUNNING_TASKS_ELEMENT_ID,
    expanded,
    direction: 'vertical',
    vertical_spacing: '2px',
    padding: '4px 0px 0px 0px',
    margin: '8px 0px 0px 0px',
    header: {
      title: {
        tag: 'markdown',
        content: `<font color='blue'>●</font> ${headerText}`,
        text_size: 'notation'
      },
      vertical_align: 'center',
      icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', color: 'grey', size: '14px 14px' },
      icon_position: 'right',
      icon_expanded_angle: -180
    },
    elements: [
      {
        tag: 'markdown',
        content: lines.join('\n'),
        text_size: 'notation',
        margin: '0px 0px 0px 12px'
      }
    ]
  };
}

function isWebSessionFooterElement(element: Record<string, unknown> | undefined): boolean {
  if (!element) return false;
  if (element.element_id === LARK_COMPACT_FOOTER_ELEMENT_ID) return true;
  if (element.tag === 'markdown' && element.text_size === 'x-small') {
    return typeof element.content === 'string' && element.content.includes('/sessions');
  }
  if (element.tag === 'column_set' && Array.isArray(element.columns)) {
    return element.columns.some(col => {
      const colRec = col as { elements?: Array<Record<string, unknown>> } | undefined;
      return Array.isArray(colRec?.elements) && colRec.elements.some(isWebSessionFooterElement);
    });
  }
  return false;
}

/**
 * 将「在途进行中任务」区块轻巧且幂等地附着到任意 Schema 2.0 交互卡片（如 AskUserQuestion / ConfirmAction）：
 * - 始终插在底部 Web 会话链接之前（且绝不进入 `form` 容器），不破坏交互按钮与表单布局；
 * - 若卡片已有旧的 `assistant_running_tasks` 区块则原地刷新；0 个任务时清理旧区块或原样返回。
 */
export function withLarkCardRunningTasks(
  card: Record<string, unknown>,
  tasks: readonly LarkRunningTask[] | undefined,
  options: { webBaseUrl?: string; locale?: Locale } = {}
): Record<string, unknown> {
  const body = card.body as { elements?: Array<Record<string, unknown>> } | undefined;
  if (!body || !Array.isArray(body.elements)) return card;

  const filtered = body.elements.filter(el => el?.element_id !== LARK_RUNNING_TASKS_ELEMENT_ID);
  const hadExisting = filtered.length !== body.elements.length;
  const panel = buildLarkRunningTasksElement(tasks, options);
  if (!panel) {
    if (!hadExisting) return card;
    return { ...card, body: { ...body, elements: filtered } };
  }

  const nextElements = [...filtered];
  const last = nextElements.at(-1);
  if (isWebSessionFooterElement(last)) {
    nextElements.splice(nextElements.length - 1, 0, panel);
  } else {
    nextElements.push(panel);
  }

  return {
    ...card,
    body: {
      ...body,
      elements: nextElements
    }
  };
}

/**
 * 构造纯程序性编排会话在途任务查询器（主会话与任意启用 SuperAgent 的普通会话共用）：
 * - 按 `task.ownerSessionId` 严格过滤出属于当前会话的 `state === 'running'` 且未归档事项；
 * - 缺省 `ownerSessionId` 的历史老便签自动归属主会话（保持 100% 向后兼容）；
 * - 没有任何在途事项的普通会话与侧边会话始终返回空数组；
 * - 任何查询异常均静默降级返回空数组，绝不阻塞或导致飞书卡片发送失败。
 */
export function createSessionRunningTasksProvider(
  options: MainSessionRunningTasksProviderOptions
): LarkRunningTasksProvider {
  return async (sessionId, hint) => {
    const sid = sessionId?.trim();
    if (!sid) return [];
    if (hint?.sessionSource === 'side-chat') return [];
    try {
      const mainId = typeof options.getMainSessionId === 'function'
        ? options.getMainSessionId()?.trim()
        : undefined;
      let isMain = hint?.sessionSource === 'assistant-main' || Boolean(mainId && mainId === sid);
      let isOrchestrator = isMain;
      if (!isOrchestrator && typeof options.getSession === 'function') {
        const session = await options.getSession(sid);
        if (session?.source === 'assistant-main') {
          isMain = true;
          isOrchestrator = true;
        } else if (session?.orchestratorMode === 'on' || session?.orchestratorMode === 'once') {
          isOrchestrator = true;
        }
      }
      if (!isOrchestrator && typeof options.hasOwnedRunningTasks === 'function') {
        if (await options.hasOwnedRunningTasks(sid)) isOrchestrator = true;
      }
      if (!isOrchestrator) return [];

      const tasks = await options.listTasks();
      if (!Array.isArray(tasks) || tasks.length === 0) return [];
      const running: LarkRunningTask[] = [];
      for (const task of tasks) {
        if (!task || task.state !== 'running' || task.archivedAt) continue;
        const explicitOwner = task.ownerSessionId?.trim();
        const belongsToSession = explicitOwner
          ? explicitOwner === sid
          : isMain;
        if (!belongsToSession) continue;
        const taskSessionId = task.sessionId?.trim();
        running.push({
          ...(task.id ? { id: task.id } : {}),
          title: task.stageTitle?.trim() || task.title?.trim() || task.id || '',
          ...(taskSessionId ? { sessionId: taskSessionId } : {})
        });
      }
      return running;
    } catch {
      return [];
    }
  };
}

/** 向后兼容导出别名，等价于 `createSessionRunningTasksProvider`。 */
export const createMainSessionRunningTasksProvider = createSessionRunningTasksProvider;

/** 统一安全调用在途任务查询器（同步抛错与异步 reject 均静默降级为空数组）。 */
export async function resolveRunningTasksSafely(
  provider: LarkRunningTasksProvider | undefined,
  sessionId: string | undefined,
  hint?: { sessionSource?: string }
): Promise<readonly LarkRunningTask[]> {
  const sid = sessionId?.trim();
  if (!provider || !sid) return [];
  try {
    const items = await provider(sid, hint);
    return Array.isArray(items) && items.length > 0 ? items : [];
  } catch {
    return [];
  }
}
