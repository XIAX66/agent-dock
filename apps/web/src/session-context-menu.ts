import type { Locale } from '@agent-dock/agent-dock-shared';
import type { Session } from './api';
import { bi, getCurrentLocale } from './i18n';
import { modelBadge, modelBadgeText } from './model-label';
import { absoluteActivityTime, sessionStatusLabel } from './session-details';
import { sessionLabel } from './session-groups';
import { sessionUrl } from './session-url';
import {
  placeContextMenu,
  type ContextMenuPlacement
} from './context-menu/placement';
import type {
  ContextMenuPoint,
  ContextMenuSize,
  ContextMenuViewport
} from './context-menu/types';

export {
  placeContextMenu,
  type ContextMenuPlacement,
  type ContextMenuPoint,
  type ContextMenuSize,
  type ContextMenuViewport
};

/**
 * 会话右键菜单的纯逻辑：菜单项、可打开的绝对链接、可复制的信息文本、
 * 视口内定位以及剪贴板降级。组件只负责渲染和焦点，单测全走这里。
 */

export const CONTEXT_MENU_WIDTH = 240;
export const CONTEXT_MENU_HEIGHT = 368;

export type SessionContextMenuAction = 'rename' | 'pin' | 'adopt' | 'view-note' | 'release' | 'copy-link' | 'copy-id' | 'copy-title' | 'copy-info' | 'export-trace' | 'archive';

export type SessionContextMenuAdoptState = {
  canAdopt: boolean;
  canRelease: boolean;
  companionName?: string;
  taskId?: string;
};

export type SessionContextMenuItem = { kind: 'item'; action: SessionContextMenuAction; label: string; value?: string; danger?: boolean };
export type SessionContextMenuEntry = SessionContextMenuItem | { kind: 'separator' };

/** 现有路由只生成站内路径；分享给别人的链接必须是可直接打开的绝对 URL。 */
export function sessionLink(sessionId: string, origin: string): string {
  return new URL(sessionUrl(sessionId), origin).toString();
}

/**
 * 复制给同事/贴进 issue 的纯文本。字段按「先能定位、再能复现」的顺序排，
 * 时间用本地绝对刻度，不用「几分钟前」这种会随阅读时间漂移的说法。
 */
export function sessionInfoText(session: Session, agentName?: string): string {
  const title = sessionLabel(session, agentName);
  const model = modelBadgeText(modelBadge(session.model, session.reasoningEffort)) ?? '默认';
  return [
    `标题：${title}`,
    `会话 ID：${session.id}`,
    `Agent：${agentName?.trim() || session.agentId}`,
    `模型：${model}`,
    `工作目录：${session.cwd}`,
    `状态：${sessionStatusLabel(session).text}`,
    `创建时间：${absoluteActivityTime(session.createdAt)}`,
    `更新时间：${absoluteActivityTime(session.updatedAt)}`
  ].join('\n');
}

export function sessionContextMenuEntries(
  session: Session,
  options: { agentName?: string; origin: string; locale?: Locale; adoptState?: SessionContextMenuAdoptState }
): SessionContextMenuEntry[] {
  const locale = options.locale ?? getCurrentLocale();
  const title = sessionLabel(session, options.agentName);
  const adopt = options.adoptState;
  const companionName = adopt?.companionName?.trim() || bi('小猫', 'Companion', locale);
  const companionItems: SessionContextMenuEntry[] = adopt?.canAdopt
    ? [{ kind: 'item', action: 'adopt', label: bi(`交给${companionName}接管`, `Hand over to ${companionName}`, locale) }]
    : adopt?.canRelease
      ? [
          { kind: 'item', action: 'view-note', label: bi('查看关联便签', 'View Sticky Note', locale) },
          { kind: 'item', action: 'release', label: bi('解除小猫接管', 'Release from Companion', locale) }
        ]
      : [];
  return [
    { kind: 'item', action: 'rename', label: bi('重命名会话', 'Rename Session', locale) },
    { kind: 'item', action: 'pin', label: session.pinnedAt ? bi('取消置顶', 'Unpin Session', locale) : bi('置顶会话', 'Pin Session', locale) },
    ...companionItems,
    { kind: 'separator' },
    { kind: 'item', action: 'copy-link', label: bi('复制会话链接', 'Copy Session Link', locale), value: sessionLink(session.id, options.origin) },
    { kind: 'item', action: 'copy-id', label: bi('复制会话 ID', 'Copy Session ID', locale), value: session.id },
    { kind: 'item', action: 'copy-title', label: bi('复制会话标题', 'Copy Session Title', locale), value: title },
    { kind: 'item', action: 'copy-info', label: bi('复制会话信息', 'Copy Session Info', locale), value: sessionInfoText(session, options.agentName) },
    { kind: 'item', action: 'export-trace', label: bi('导出 Trace', 'Export Trace', locale) },
    { kind: 'separator' },
    { kind: 'item', action: 'archive', label: bi('归档会话', 'Archive Session', locale), danger: true }
  ];
}

/** Shift+F10 和键盘上的菜单键（key = ContextMenu）都按右键处理。 */
export function isContextMenuKeyboardEvent(event: Pick<KeyboardEvent, 'key' | 'shiftKey'>): boolean {
  return event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10');
}

/** 长按打开菜单后浏览器仍会补发 click；这个窗口内不能把 click 当成「打开会话」。 */
export function shouldOpenSessionFromClick(suppressClickUntil: number, now: number): boolean {
  return now >= suppressClickUntil;
}

export type CopyMethod = 'clipboard' | 'execCommand';
export type CopyResult = { ok: true; method: CopyMethod } | { ok: false; message: string };

type CopyOptions = {
  clipboard?: Pick<Clipboard, 'writeText'> | null;
  execCommand?(text: string): boolean;
};

function execCommandCopy(text: string): boolean {
  if (typeof document === 'undefined') return false;
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.top = '-9999px';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  area.setSelectionRange(0, area.value.length);
  const copied = document.execCommand('copy');
  area.remove();
  return copied;
}

/**
 * 优先 Clipboard API。局域网 http 不是安全上下文，navigator.clipboard 可能不存在
 * 或直接拒绝，这时退回 execCommand；两者都失败才让 UI 提示手动复制。
 */
export async function copyText(text: string, options: CopyOptions = {}): Promise<CopyResult> {
  const clipboard = 'clipboard' in options ? options.clipboard : (typeof navigator === 'undefined' ? undefined : navigator.clipboard);
  if (clipboard?.writeText) {
    try {
      await clipboard.writeText(text);
      return { ok: true, method: 'clipboard' };
    } catch {
      // 继续尝试 execCommand。
    }
  }
  const fallback = options.execCommand ?? execCommandCopy;
  try {
    if (fallback(text)) return { ok: true, method: 'execCommand' };
  } catch {
    // 统一落到可读的失败提示。
  }
  return { ok: false, message: '复制失败，请手动选择文本复制' };
}
