import { type CompositionGuard, type ComposerKeyboardEvent } from './composer-keyboard';
import type { Locale } from '@agent-dock/agent-dock-shared';

export type AskOtherKeyAction =
  | { type: 'ignore'; preventDefault: boolean }
  | { type: 'newline' }
  | { type: 'submit' }
  | { type: 'incomplete' }
  | { type: 'mod-enter-bubble' }
  | { type: 'pass' };

/**
 * 统一解析 ask-user-question 自定义回答输入框的 placeholder 文案（zh-CN / en-US）：
 * - 显式传入 `otherPlaceholder` 时保留原文；
 * - 桌面端按「含预设选项 / 纯自由输入」清晰提示 Enter 发送、Shift+Enter 换行；
 * - 移动端/触屏端避免展示桌面端无意义的 Shift+Enter 文案。
 */
export function resolveAskOtherPlaceholder(options: {
  customPlaceholder?: string;
  isOtherOnly: boolean;
  isMobile: boolean;
  locale: Locale;
}): string {
  const custom = options.customPlaceholder?.trim();
  if (custom) return custom;
  const isEn = options.locale === 'en-US';
  if (options.isMobile) {
    if (options.isOtherOnly) {
      return isEn ? 'Enter custom answer…' : '输入自定义回答…';
    }
    return isEn ? 'Or type your own answer…' : '或写下你的想法…';
  }
  if (options.isOtherOnly) {
    return isEn
      ? 'Enter custom answer (Enter to send, Shift+Enter for newline)'
      : '输入自定义回答（Enter 发送，Shift+Enter 换行）';
  }
  return isEn
    ? 'Or type your own answer (Enter to send, Shift+Enter for newline)'
    : '或写下你的想法（Enter 发送，Shift+Enter 换行）';
}

/**
 * 统一解析 ask-user-question 自定义回答输入框未就绪时按 Enter 的轻量提示文案。
 */
export function formatAskIncompleteHint(options: {
  remaining: number;
  multiQuestion: boolean;
  locale: Locale;
}): string {
  const isEn = options.locale === 'en-US';
  if (!options.multiQuestion || options.remaining <= 0) {
    return isEn
      ? 'Please select or enter an answer before sending'
      : '请先填写或选择一个回答后再发送';
  }
  if (isEn) {
    return options.remaining === 1
      ? '1 question left — press Enter when ready'
      : `${options.remaining} questions left — press Enter when ready`;
  }
  return `还有 ${options.remaining} 题未作答，完成后按 Enter 发送`;
}

/**
 * 统一判定 ask-user-question 自定义回答框的 keydown 动作：
 * 1. 严格拦截 IME 组词态（isComposing / compositionstart~end / keyCode 229 / Safari 补发 Enter）；
 * 2. 移动端/触屏端保持 Enter 换行，避免软键盘误触提交；
 * 3. 桌面端单独按 Enter 直接提交（未答完时返回 incomplete）；Shift+Enter 换行；Alt+Enter 放行；
 * 4. ⌘/Ctrl+Enter 默认兼容提交；在 DecisionInboxPanel 中可设 `modEnterAction: 'bubble'` 交由面板聚合作答。
 */
export function classifyAskOtherKeyDown(
  event: ComposerKeyboardEvent,
  options: {
    guard: CompositionGuard;
    isMobile: boolean;
    canSubmit: boolean;
    modEnterAction?: 'submit' | 'bubble';
  }
): AskOtherKeyAction {
  const imeState = options.guard.classify(event);
  if (imeState === 'composing') return { type: 'ignore', preventDefault: false };
  if (imeState === 'composition-enter') return { type: 'ignore', preventDefault: true };
  if (event.key !== 'Enter') return { type: 'pass' };
  if (options.isMobile) return { type: 'newline' };
  if (event.shiftKey) return { type: 'newline' };
  if (event.altKey) return { type: 'pass' };
  if (event.metaKey || event.ctrlKey) {
    if (options.modEnterAction === 'bubble') return { type: 'mod-enter-bubble' };
    return options.canSubmit ? { type: 'submit' } : { type: 'incomplete' };
  }
  return options.canSubmit ? { type: 'submit' } : { type: 'incomplete' };
}

/** 在给定卡片根节点内定位并聚焦下一道未作答问题的首选输入控件。 */
export function focusAskQuestionControl(
  root: ParentNode | null,
  questionId: string,
  questionContainerAttr: 'data-ask-question' | 'data-inbox-question' = 'data-ask-question'
): void {
  if (!root || typeof root.querySelector !== 'function') return;
  const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(questionId)
    : questionId.replace(/"/g, '\\"');
  const directInput = root.querySelector<HTMLElement>(`[data-ask-other-input="${escaped}"]`);
  if (directInput && typeof directInput.focus === 'function') {
    directInput.focus();
    return;
  }
  const container = root.querySelector<HTMLElement>(`[${questionContainerAttr}="${escaped}"]`);
  const fallback = container?.querySelector<HTMLElement>(
    'textarea:not(:disabled), input:not(:disabled), [data-ask-option]:not([aria-disabled="true"]), [role="radio"]:not([aria-disabled="true"]), [role="checkbox"]:not([aria-disabled="true"]), [data-ask-other-toggle]:not([aria-disabled="true"])'
  );
  fallback?.focus();
}
