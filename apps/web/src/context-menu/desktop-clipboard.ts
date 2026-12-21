/**
 * Electron 桌面壳剪贴板桥接访问器与安全上下文判断。
 *
 * 浏览器端 `window.agentdockDesktop?.clipboard` 不存在，自动走 Web Clipboard API；
 * Electron 桌面端通过 preload 暴露的无弹窗 `paste / pastePlainText / readText` 实现原生级无缝粘贴。
 */
export interface DesktopClipboardApi {
  paste(): Promise<boolean>;
  pastePlainText(): Promise<boolean>;
  readText(): Promise<string>;
}

export function desktopClipboardApi(): DesktopClipboardApi | undefined {
  if (typeof window === 'undefined') return undefined;
  const api = window.agentdockDesktop?.clipboard;
  return api && typeof api.paste === 'function' ? api : undefined;
}

export function isElectronDesktop(win: Window | undefined = typeof window === 'undefined' ? undefined : window): boolean {
  return Boolean(win?.agentdockDesktop);
}

export function isSecureClipboardContext(win: Window | undefined = typeof window === 'undefined' ? undefined : window): boolean {
  if (!win) return false;
  if (isElectronDesktop(win)) return true;
  return Boolean(win.isSecureContext);
}
