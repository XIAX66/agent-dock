/**
 * 全站配置表单统一校验定位工具：
 * - 当存在未填或非法必填项时，允许用户点击保存触发校验；
 * - 自动平滑滚动到第一个缺失/非法字段、播放红色边框高亮脉冲并聚焦输入框，
 *   彻底消除「保存按钮静默置灰、用户不知道哪里缺了啥」的阻塞体验。
 */

export interface FocusInvalidFieldOptions {
  /** 优先匹配的 data-validation-field / data-settings-field / data-testid 值 */
  fieldId?: string;
  /** 备选精确 CSS 选择器 */
  selector?: string;
  /** 限定搜索根节点（默认 document） */
  root?: ParentNode | null;
  /** 高亮脉冲持续时间（ms，默认 1800） */
  flashMs?: number;
}

const PRIMARY_FOCUSABLE_SELECTOR = [
  'input:not([disabled]):not([type="hidden"])',
  'textarea:not([disabled])',
  'select:not([disabled])',
  '[contenteditable="true"]',
  '[role="combobox"]:not([aria-disabled="true"])'
].join(', ');

const FALLBACK_FOCUSABLE_SELECTOR = 'button:not([disabled])';

const FOCUSABLE_SELECTOR = `${PRIMARY_FOCUSABLE_SELECTOR}, ${FALLBACK_FOCUSABLE_SELECTOR}`;

const flashTimers = new WeakMap<Element, ReturnType<typeof setTimeout>>();

function escapeAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

export function resolveInvalidFieldElement(options: FocusInvalidFieldOptions): HTMLElement | null {
  const root = options.root ?? (typeof document !== 'undefined' ? document : null);
  if (!root) return null;

  if (options.fieldId) {
    const escaped = escapeAttrValue(options.fieldId);
    const byValidation = root.querySelector<HTMLElement>(`[data-validation-field="${escaped}"]`);
    if (byValidation) return byValidation;
    const bySettings = root.querySelector<HTMLElement>(`[data-settings-field="${escaped}"]`);
    if (bySettings) return bySettings;
    const byTestId = root.querySelector<HTMLElement>(`[data-testid="${escaped}"]`);
    if (byTestId) return byTestId;
  }

  if (options.selector) {
    return root.querySelector<HTMLElement>(options.selector);
  }

  return null;
}

export function findFocusableInContainer(container: HTMLElement): HTMLElement | null {
  if (container.matches(FOCUSABLE_SELECTOR)) {
    return container;
  }
  return container.querySelector<HTMLElement>(PRIMARY_FOCUSABLE_SELECTOR)
    ?? container.querySelector<HTMLElement>(FALLBACK_FOCUSABLE_SELECTOR);
}

/**
 * 同步定位并聚焦指定校验失败字段：平滑滚动到视口居中、触发红色高亮脉冲并聚焦输入控件。
 */
export function focusInvalidFieldNow(options: FocusInvalidFieldOptions): boolean {
  const target = resolveInvalidFieldElement(options);
  if (!target) return false;

  if (typeof target.scrollIntoView === 'function') {
    target.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
  }

  const prevTimer = flashTimers.get(target);
  if (prevTimer) clearTimeout(prevTimer);
  target.removeAttribute('data-validation-flash');
  // 强制重排以支持连续多次点击保存时重播红色定位脉冲
  void target.offsetWidth;
  target.setAttribute('data-validation-flash', 'true');
  const flashMs = options.flashMs ?? 1_800;
  flashTimers.set(
    target,
    setTimeout(() => {
      target.removeAttribute('data-validation-flash');
      flashTimers.delete(target);
    }, flashMs)
  );

  const focusable = findFocusableInContainer(target);
  if (focusable && typeof focusable.focus === 'function') {
    try {
      focusable.focus({ preventScroll: true });
    } catch {
      focusable.focus();
    }
  }
  return true;
}

/**
 * 延迟至下一帧（等待 Tab 切换 / Step 切换 / 折叠区展开提交 DOM 后）再定位并聚焦第一个缺失/非法字段。
 */
export function focusInvalidField(options: FocusInvalidFieldOptions): void {
  if (typeof window === 'undefined') return;
  const run = () => {
    focusInvalidFieldNow(options);
  };
  if (typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(run);
    });
  } else {
    setTimeout(run, 0);
  }
}
