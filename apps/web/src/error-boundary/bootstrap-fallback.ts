import {
  buildDiagnosticReport,
  copyDiagnosticText,
  isChunkLoadError,
  navigateHomeSafely,
  normalizeError,
  redactSensitiveText,
  resolveSafeLocale,
  resolveSafeTheme,
  type ErrorCategory
} from './diagnostics';

declare global {
  interface Window {
    __agentdockBoot?: {
      mounted: boolean;
      markMounted(): void;
      showFallback?(error: unknown, category?: ErrorCategory): void;
    };
  }
}

export interface BootstrapFallbackOptions {
  error: unknown;
  category?: ErrorCategory;
  scope?: string;
  container?: HTMLElement | null;
}

const FALLBACK_OVERLAY_ID = 'agentdock-bootstrap-fallback';

/**
 * Marks React as successfully mounted so the inline pre-mount fallback in index.html
 * yields control to AppErrorBoundary and chunk-recovery listeners.
 */
export function markAppMounted(): void {
  if (typeof window === 'undefined') return;
  try {
    window.__agentdockBoot?.markMounted();
  } catch {
    // ignore
  }
  const existing = document.getElementById(FALLBACK_OVERLAY_ID);
  if (existing && existing.parentNode) {
    existing.parentNode.removeChild(existing);
  }
}

/**
 * Zero-dependency DOM-level fallback renderer (no React, no Tailwind, no external font required).
 * Used when:
 * - React fails to mount (`createRoot` throws)
 * - Stale chunk reload cooldown is exhausted outside a React ErrorBoundary
 * - Uncaught fatal error escapes React 19 root
 */
export function renderBootstrapFallback(options: BootstrapFallbackOptions): HTMLElement | null {
  if (typeof document === 'undefined' || !document.body) return null;

  const error = normalizeError(options.error);
  const category: ErrorCategory = options.category ?? (isChunkLoadError(error) ? 'chunk-mismatch' : 'bootstrap-error');
  const scope = options.scope ?? (category === 'chunk-mismatch' ? 'chunk-load' : 'bootstrap');
  const locale = resolveSafeLocale();
  const dark = resolveSafeTheme() === 'dark';
  const zh = locale === 'zh-CN';
  const report = buildDiagnosticReport({ error, scope, category, locale, theme: dark ? 'dark' : 'light' });
  const summary = redactSensitiveText(error.message || error.name || (zh ? '未知错误' : 'Unknown error'));

  const isChunk = category === 'chunk-mismatch';
  const badgeText = isChunk
    ? (zh ? '资源已更新' : 'Resources Updated')
    : (zh ? '启动异常' : 'Startup Error');
  const titleText = isChunk
    ? (zh ? '页面资源已更新，请刷新加载最新版本' : 'App assets updated — please reload')
    : (zh ? '页面加载遇到了意外问题' : 'AgentDock could not finish loading');
  const descText = isChunk
    ? (zh
      ? 'AgentDock 服务端已发布新版本，当前标签页缓存的旧脚本已失效。刷新页面即可恢复，你的会话与历史记录安全保存在服务端。'
      : 'The AgentDock server was updated and an older lazy bundle in this tab is no longer available. Reload to continue — your sessions and history remain safe on the server.')
    : (zh
      ? '前端运行遇到未捕获异常，已阻止白屏。你可以刷新页面、回到首页，或复制脱敏诊断信息用于排查。'
      : 'An unexpected frontend error occurred and was contained to prevent a blank screen. Reload the page, return home, or copy sanitized diagnostics.');

  const palette = dark
    ? {
        bg: '#212121',
        card: '#2a2a2a',
        border: '#383838',
        borderSoft: '#333333',
        text: '#ececec',
        muted: '#9b9b9b',
        subtleBg: '#242424',
        btnPrimaryBg: '#ececec',
        btnPrimaryFg: '#171717',
        btnBg: '#2f2f2f',
        btnFg: '#e0e0e0',
        amberDot: '#eea43c',
        amberBg: 'rgba(238, 164, 60, 0.14)',
        amberFg: '#f2b65e',
        shadow: '0 20px 50px -24px rgba(0, 0, 0, 0.72)'
      }
    : {
        bg: '#ffffff',
        card: '#ffffff',
        border: '#e5e5e5',
        borderSoft: '#ececec',
        text: '#0d0d0d',
        muted: '#6b6b6b',
        subtleBg: '#fafafa',
        btnPrimaryBg: '#0d0d0d',
        btnPrimaryFg: '#ffffff',
        btnBg: '#ffffff',
        btnFg: '#262626',
        amberDot: '#d97706',
        amberBg: 'rgba(217, 119, 6, 0.10)',
        amberFg: '#b45309',
        shadow: '0 18px 46px -26px rgba(0, 0, 0, 0.18)'
      };

  const targetContainer = options.container ?? document.getElementById(FALLBACK_OVERLAY_ID) ?? (() => {
    const overlay = document.createElement('div');
    overlay.id = FALLBACK_OVERLAY_ID;
    document.body.appendChild(overlay);
    return overlay;
  })();

  targetContainer.innerHTML = '';
  targetContainer.setAttribute('data-testid', 'bootstrap-error-fallback');
  targetContainer.setAttribute('data-error-category', category);
  targetContainer.setAttribute('role', 'alert');
  targetContainer.style.cssText = [
    'position:fixed',
    'inset:0',
    'z-index:99999',
    'display:flex',
    'align-items:center',
    'justify-content:center',
    'overflow-y:auto',
    'padding:16px',
    `background:${palette.bg}`,
    `color:${palette.text}`,
    'font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI","Helvetica Neue",sans-serif',
    '-webkit-font-smoothing:antialiased',
    'box-sizing:border-box'
  ].join(';');

  const card = document.createElement('div');
  card.style.cssText = [
    'width:100%',
    'max-width:460px',
    'min-width:0',
    'border-radius:16px',
    `border:1px solid ${palette.border}`,
    `background:${palette.card}`,
    `box-shadow:${palette.shadow}`,
    'padding:24px',
    'box-sizing:border-box'
  ].join(';');

  const badge = document.createElement('div');
  badge.style.cssText = [
    'display:inline-flex',
    'align-items:center',
    'gap:8px',
    'border-radius:9999px',
    `background:${palette.amberBg}`,
    `color:${palette.amberFg}`,
    'padding:4px 10px',
    'font-size:12px',
    'font-weight:600',
    'line-height:1.2'
  ].join(';');

  const dot = document.createElement('span');
  dot.style.cssText = `width:7px;height:7px;border-radius:9999px;background:${palette.amberDot};flex-shrink:0;`;
  badge.appendChild(dot);
  badge.appendChild(document.createTextNode(`AgentDock · ${badgeText}`));

  const heading = document.createElement('h1');
  heading.textContent = titleText;
  heading.style.cssText = `margin:14px 0 0;font-size:18px;font-weight:600;line-height:1.35;letter-spacing:-0.01em;color:${palette.text};overflow-wrap:anywhere;`;

  const desc = document.createElement('p');
  desc.textContent = descText;
  desc.style.cssText = `margin:8px 0 0;font-size:13.5px;line-height:1.6;color:${palette.muted};overflow-wrap:anywhere;`;

  const actions = document.createElement('div');
  actions.style.cssText = 'margin-top:20px;display:flex;flex-wrap:wrap;gap:8px;';

  const makeButton = (label: string, primary: boolean, testId: string, onClick: () => void) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = label;
    btn.setAttribute('data-testid', testId);
    btn.style.cssText = [
      'display:inline-flex',
      'align-items:center',
      'justify-content:center',
      'min-height:36px',
      'padding:0 14px',
      'border-radius:10px',
      'font-size:13px',
      'font-weight:500',
      'cursor:pointer',
      'max-width:100%',
      primary
        ? `border:1px solid transparent;background:${palette.btnPrimaryBg};color:${palette.btnPrimaryFg};`
        : `border:1px solid ${palette.border};background:${palette.btnBg};color:${palette.btnFg};`
    ].join(';');
    btn.addEventListener('click', onClick);
    return btn;
  };

  actions.appendChild(makeButton(zh ? '刷新页面' : 'Reload Page', true, 'bootstrap-fallback-reload', () => {
    window.location.reload();
  }));
  actions.appendChild(makeButton(zh ? '回到首页' : 'Back to Home', false, 'bootstrap-fallback-home', () => {
    navigateHomeSafely();
  }));

  const copyBtn = makeButton(zh ? '复制诊断信息' : 'Copy Diagnostics', false, 'bootstrap-fallback-copy', () => {
    void copyDiagnosticText(report).then(ok => {
      if (!ok) return;
      copyBtn.textContent = zh ? '已复制脱敏诊断' : 'Diagnostics Copied';
      window.setTimeout(() => {
        copyBtn.textContent = zh ? '复制诊断信息' : 'Copy Diagnostics';
      }, 2_000);
    });
  });
  actions.appendChild(copyBtn);

  const details = document.createElement('details');
  details.setAttribute('data-testid', 'bootstrap-fallback-details');
  details.style.cssText = `margin-top:16px;border-top:1px solid ${palette.borderSoft};padding-top:12px;`;

  const summaryEl = document.createElement('summary');
  summaryEl.textContent = zh ? '技术详情（已自动脱敏）' : 'Technical details (sanitized)';
  summaryEl.style.cssText = `cursor:pointer;font-size:12px;font-weight:500;color:${palette.muted};user-select:none;`;

  const pre = document.createElement('pre');
  pre.textContent = `${summary}\n\n${report}`;
  pre.style.cssText = [
    'margin:10px 0 0',
    'max-height:180px',
    'overflow:auto',
    'border-radius:10px',
    `border:1px solid ${palette.borderSoft}`,
    `background:${palette.subtleBg}`,
    `color:${palette.muted}`,
    'padding:10px 12px',
    'font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace',
    'font-size:11.5px',
    'line-height:1.5',
    'white-space:pre-wrap',
    'overflow-wrap:anywhere'
  ].join(';');

  details.appendChild(summaryEl);
  details.appendChild(pre);

  card.appendChild(badge);
  card.appendChild(heading);
  card.appendChild(desc);
  card.appendChild(actions);
  card.appendChild(details);
  targetContainer.appendChild(card);

  return targetContainer;
}
