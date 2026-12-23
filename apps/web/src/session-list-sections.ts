import {
  stripLeadingFixedTitlePrefix,
  type FixedSessionTitlePrefixKind,
  type Locale
} from '@agent-dock/agent-dock-shared';
import type { Session } from './api';
import { bi, getCurrentLocale } from './i18n';
import { isScheduledSession } from './schedule-view';
import { sideChatParentId } from './side-chat-link';

export type SidebarListSectionKey = 'regular' | 'mainTasks' | 'machine';

export interface SidebarSectionCollapseState {
  /** 正常新建会话类目：默认展开。 */
  regular: boolean;
  /** 主会话任务类目：默认展开，可一键收起。 */
  mainTasks: boolean;
  /** 自动 / 机器会话类目（列表最底部）：默认收起。 */
  machine: boolean;
}

export const SIDEBAR_SECTION_COLLAPSE_KEY = 'agentdock:sidebar-sections-collapsed';

export const DEFAULT_SIDEBAR_SECTION_COLLAPSED: SidebarSectionCollapseState = {
  regular: false,
  mainTasks: false,
  machine: true
};

/** 兼容本地存储中的旧值或残缺值，确保三个类目的折叠态始终合法。 */
export function normalizeSidebarSectionCollapsed(
  raw: Partial<SidebarSectionCollapseState> | null | undefined
): SidebarSectionCollapseState {
  return {
    regular: typeof raw?.regular === 'boolean' ? raw.regular : DEFAULT_SIDEBAR_SECTION_COLLAPSED.regular,
    mainTasks: typeof raw?.mainTasks === 'boolean' ? raw.mainTasks : DEFAULT_SIDEBAR_SECTION_COLLAPSED.mainTasks,
    machine: typeof raw?.machine === 'boolean' ? raw.machine : DEFAULT_SIDEBAR_SECTION_COLLAPSED.machine
  };
}

export function toggleSidebarSectionCollapsed(
  current: Partial<SidebarSectionCollapseState> | null | undefined,
  key: SidebarListSectionKey
): SidebarSectionCollapseState {
  const normalized = normalizeSidebarSectionCollapsed(current);
  return { ...normalized, [key]: !normalized[key] };
}

/** 解析飞书机器人会话 `sourceId` 的子类型（告警正则 / 单轮自动 / 群聊 / 私聊）。 */
function parseLarkSourceSubkind(
  sourceId: string | undefined | null
): 'alert' | 'auto' | 'group' | 'dm' | undefined {
  const raw = (sourceId ?? '').trim();
  if (!raw) return undefined;
  const parts = raw.split(':');
  if (parts.length < 2) return undefined;
  if (parts.length === 2) return 'dm';
  const chatType = parts[2];
  const scope = parts.slice(3).join(':');
  if (scope.startsWith('regex-thread:') || scope.startsWith('regex-dedup:')) return 'alert';
  if (scope.startsWith('turn:')) return 'auto';
  if (chatType === 'group') return 'group';
  if (chatType === 'p2p') return 'dm';
  return undefined;
}

/**
 * 是否属于自动化 / 机器类高频会话（统一收拢到时间视图最底部的默认折叠组）：
 * - 定时任务（`source === 'schedule'` 或 `side-chat` 定时任务种子）
 * - 飞书正则告警触发（`regex-thread` / `regex-dedup`）与每轮新开（`turn:`）
 * - 飞书表情触发（`lark-avatar-reaction`）
 */
export function isAutomatedMachineSession(
  session: Pick<Session, 'source' | 'sourceId' | 'systemPrompt'>
): boolean {
  if (isScheduledSession(session)) return true;
  if (session.source === 'lark-avatar-reaction') return true;
  if (session.source === 'lark') {
    const subkind = parseLarkSourceSubkind(session.sourceId);
    return subkind === 'alert' || subkind === 'auto';
  }
  return false;
}

export interface MainSessionOwnershipContext {
  mainSessionId?: string;
  ancestorSessionIds?: readonly string[];
  /** 已由主会话（或其历代祖先）派出或接管的便签/任务会话 ID 集合。 */
  mainTaskSessionIds?: ReadonlySet<string>;
}

/**
 * 是否属于「主会话任务」类目（由主会话小猫派出或接管的侧边任务，排除定时任务等机器会话）。
 */
export function isMainSessionTask(
  session: Pick<Session, 'id' | 'source' | 'sourceId' | 'systemPrompt'>,
  context: MainSessionOwnershipContext
): boolean {
  if (isAutomatedMachineSession(session)) return false;
  if (context.mainTaskSessionIds?.has(session.id)) return true;
  const parentId = sideChatParentId(session);
  if (!parentId) return false;
  if (context.mainSessionId && parentId === context.mainSessionId) return true;
  if (context.ancestorSessionIds?.includes(parentId)) return true;
  return false;
}

export interface PartitionedTimeViewSections {
  /** 正常新建会话（手动对话 + 真人飞书私聊/群聊 + 替身 + 普通侧聊等）。 */
  regular: Session[];
  /** 主会话派出的任务 / 侧边会话（独立类目，可一键收起）。 */
  mainTasks: Session[];
  /** 自动 / 机器会话（定时任务、飞书正则告警、表情触发等，放列表最底部默认收起）。 */
  machine: Session[];
}

/**
 * 时间视图极简三区划分（输入为已去掉置顶会话并按活跃时间倒序的 `unpinnedSessions`）：
 * 1. `regular`：正常新建与真人会话，保持在前、默认展开；
 * 2. `mainTasks`：主会话派出的任务会话，独立类目、可收起；
 * 3. `machine`：自动 / 机器会话，扁平时间列表收拢至底部、默认收起。
 */
export function partitionTimeViewSections(
  sessions: readonly Session[],
  context: MainSessionOwnershipContext = {}
): PartitionedTimeViewSections {
  const regular: Session[] = [];
  const mainTasks: Session[] = [];
  const machine: Session[] = [];
  for (const session of sessions) {
    if (isAutomatedMachineSession(session)) {
      machine.push(session);
    } else if (isMainSessionTask(session, context)) {
      mainTasks.push(session);
    } else {
      regular.push(session);
    }
  }
  return { regular, mainTasks, machine };
}

export interface SessionSuffixTag {
  label: string;
  tone: 'neutral' | 'amber';
  kind: string;
}

function suffixTagFromPrefixKind(kind: FixedSessionTitlePrefixKind, locale: Locale): SessionSuffixTag {
  switch (kind) {
    case 'lark-avatar':
      return { label: bi('AI 替身', 'Avatar', locale), tone: 'neutral', kind };
    case 'lark-group':
      return { label: bi('飞书群', 'Lark Group', locale), tone: 'neutral', kind };
    case 'lark-dm':
      return { label: bi('飞书私聊', 'Lark DM', locale), tone: 'neutral', kind };
    case 'alert':
      return { label: bi('告警', 'Alert', locale), tone: 'amber', kind };
    case 'schedule':
      return { label: bi('定时', 'Sched', locale), tone: 'neutral', kind };
    case 'reaction':
      return { label: bi('表情触发', 'Reaction', locale), tone: 'neutral', kind };
    case 'side-chat':
      return { label: bi('侧聊', 'Side', locale), tone: 'neutral', kind };
    case 'lark':
      return { label: bi('飞书', 'Lark', locale), tone: 'neutral', kind };
  }
}

/**
 * 解析放在会话标题后面的克制尾标（#147）：
 * - 核心内容永远在最前，固定来源/类型标签弱化后置；
 * - 普通手动新建会话返回 `undefined`，保持零噪音。
 */
export function resolveSessionSuffixTag(
  session: Pick<Session, 'source' | 'sourceId' | 'systemPrompt' | 'title' | 'titleSource'>,
  options: {
    botName?: string;
    locale?: Locale;
    /** 在「主会话任务」类目内省略纯 `侧聊` 尾标，避免与类目头重复。 */
    inMainTasksSection?: boolean;
  } = {}
): SessionSuffixTag | undefined {
  const locale = options.locale ?? getCurrentLocale();

  if (isScheduledSession(session)) {
    return { label: bi('定时', 'Sched', locale), tone: 'neutral', kind: 'schedule' };
  }
  if (session.source === 'lark-avatar') {
    const wakeMatch = session.systemPrompt?.match(/唤醒指令[：:]\s*([^\s（(\n]+)（wakeCommandId=([^）)\n]+)）/);
    if (wakeMatch?.[1]) {
      const rawDisplay = wakeMatch[1].trim();
      const wakeDisplay = rawDisplay === '@我' ? bi('@我', '@Me', locale) : rawDisplay;
      return {
        label: `${bi('AI 替身', 'Avatar', locale)} · ${wakeDisplay}`,
        tone: 'neutral',
        kind: 'lark-avatar'
      };
    }
    return { label: bi('AI 替身', 'Avatar', locale), tone: 'neutral', kind: 'lark-avatar' };
  }
  if (session.source === 'lark-avatar-reaction') {
    return { label: bi('表情触发', 'Reaction', locale), tone: 'neutral', kind: 'reaction' };
  }
  if (session.source === 'lark') {
    const subkind = parseLarkSourceSubkind(session.sourceId);
    if (subkind === 'alert') {
      return { label: bi('告警', 'Alert', locale), tone: 'amber', kind: 'alert' };
    }
    if (subkind === 'auto') {
      return { label: bi('自动', 'Auto', locale), tone: 'neutral', kind: 'auto' };
    }
    if (subkind === 'dm') {
      return { label: bi('飞书私聊', 'Lark DM', locale), tone: 'neutral', kind: 'lark-dm' };
    }
    if (subkind === 'group') {
      return { label: bi('飞书群', 'Lark Group', locale), tone: 'neutral', kind: 'lark-group' };
    }
    return { label: options.botName?.trim() || bi('飞书', 'Lark', locale), tone: 'neutral', kind: 'lark' };
  }
  if (session.source === 'import') {
    return { label: bi('导入', 'Import', locale), tone: 'neutral', kind: 'import' };
  }
  if (session.source === 'side-chat') {
    if (options.inMainTasksSection) return undefined;
    return { label: bi('侧聊', 'Side', locale), tone: 'neutral', kind: 'side-chat' };
  }

  // 兜底：若历史标题本身带有固定式前缀（且非用户显式手改），被剥离后自动转为克制尾标。
  if (session.title && session.titleSource !== 'user') {
    const stripped = stripLeadingFixedTitlePrefix(session.title);
    if (stripped.prefixKind && stripped.title) {
      return suffixTagFromPrefixKind(stripped.prefixKind, locale);
    }
  }
  return undefined;
}
