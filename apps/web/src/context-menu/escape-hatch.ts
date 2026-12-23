import { isTouchOrMobileViewport } from '../mobile-ui';
import { findEditableElement, isEditableComposing, isPasswordOrCredentialInput } from './editable-adapter';

export interface EscapeHatchInput {
  enabled: boolean;
  shiftKey: boolean;
  target: EventTarget | null;
  lastPointerType: string | null;
  isElectron: boolean;
  isSecureContext: boolean;
  isTouchViewport?: boolean;
}

export type BypassReason =
  | 'disabled'
  | 'shift-key'
  | 'touch-or-mobile'
  | 'native-attr'
  | 'password-or-credential'
  | 'media-or-iframe'
  | 'antd-popup'
  | 'insecure-editable'
  | 'ime-composing'
  | null;

const NATIVE_EXEMPT_SELECTORS = [
  '[data-context-menu="native"]',
  'video',
  'audio',
  'iframe',
  '.ant-select-dropdown',
  '.ant-picker-dropdown',
  '.ant-dropdown',
  '.ant-popover',
  '[data-custom-select-listbox="true"]'
].join(', ');

export function elementFromEventTarget(target: EventTarget | null): Element | null {
  if (!target || typeof target !== 'object') return null;
  if (typeof Element !== 'undefined' && target instanceof Element) return target;
  if (typeof Node !== 'undefined' && target instanceof Node) return target.parentElement;
  if (typeof (target as Partial<Element>).closest === 'function') return target as Element;
  const parent = (target as { parentElement?: Element | null }).parentElement;
  if (parent && typeof parent.closest === 'function') return parent;
  return null;
}

/**
 * 四重原生逃生闸门 + 局域网非 HTTPS 输入框放行策略（native_on_insecure_input）：
 *
 * 1. 设置总开关关闭 -> 放行原生；
 * 2. Shift + 右键（严禁检测 ctrlKey，以免误杀 macOS Ctrl+左键模拟右键）-> 放行原生；
 * 3. 触屏/移动端零劫持 -> 放行原生；
 * 4. DOM 声明式豁免（[data-context-menu="native"]、密码/凭证输入、音视频、iframe、AntD 下拉）-> 放行原生；
 * 5. 非安全上下文（!isSecureContext 且非 Electron）下的可编辑输入框 -> 直接放行原生右键菜单；
 * 6. IME 组字态 -> 放行不打断。
 */
export function evaluateContextMenuBypass(input: EscapeHatchInput): BypassReason {
  if (!input.enabled) return 'disabled';
  if (input.shiftKey) return 'shift-key';

  const touch = input.isTouchViewport ?? isTouchOrMobileViewport();
  if (touch) return 'touch-or-mobile';
  if (input.lastPointerType && input.lastPointerType !== 'mouse') return 'touch-or-mobile';

  const el = elementFromEventTarget(input.target);
  if (!el) return null;

  if (el.closest('[data-context-menu="native"]')) return 'native-attr';
  if (isPasswordOrCredentialInput(el)) return 'password-or-credential';
  if (el.closest('video, audio, iframe')) return 'media-or-iframe';
  if (el.closest('.ant-select-dropdown, .ant-picker-dropdown, .ant-dropdown, .ant-popover, [data-custom-select-listbox="true"]')) return 'antd-popup';
  // 安全网覆盖组合选择器
  if (el.closest(NATIVE_EXEMPT_SELECTORS)) return 'native-attr';

  const editable = findEditableElement(el);
  if (editable) {
    if (isEditableComposing(editable)) return 'ime-composing';
    // 用户拍板决策 1（native_on_insecure_input）：仅当非安全上下文且非 Electron 下的输入框放行原生。
    if (!input.isSecureContext && !input.isElectron) return 'insecure-editable';
  }

  return null;
}

export function shouldBypassCustomContextMenu(input: EscapeHatchInput): boolean {
  return evaluateContextMenuBypass(input) !== null;
}
