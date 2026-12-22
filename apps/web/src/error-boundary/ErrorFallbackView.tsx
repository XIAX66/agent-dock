import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Copy, Home, RefreshCw, RotateCcw, X } from 'lucide-react';
import type { Locale } from '@agent-dock/agent-dock-shared';
import { tWeb, type WebMessageKey } from '../i18n';
import {
  buildDiagnosticReport,
  copyDiagnosticText,
  navigateHomeSafely,
  normalizeError,
  redactSensitiveText,
  resolveSafeLocale,
  type ErrorBoundaryVariant,
  type ErrorCategory
} from './diagnostics';
import './error-boundary.css';

export interface ErrorFallbackViewProps {
  error: unknown;
  variant: ErrorBoundaryVariant;
  scope: string;
  category: ErrorCategory;
  componentStack?: string;
  title?: string;
  description?: string;
  rawFallbackText?: string;
  locale?: Locale;
  modal?: boolean;
  onRetry?: () => void;
  onReload?: () => void;
  onHome?: () => void;
  onClose?: () => void;
  closeLabel?: string;
}

function safeTranslate(
  key: WebMessageKey,
  locale: Locale,
  fallbackZh: string,
  fallbackEn: string
): string {
  try {
    return tWeb(key, undefined, locale);
  } catch {
    return locale === 'en-US' ? fallbackEn : fallbackZh;
  }
}

export function ErrorFallbackView({
  error,
  variant,
  scope,
  category,
  componentStack,
  title,
  description,
  rawFallbackText,
  locale: localeProp,
  modal = false,
  onRetry,
  onReload,
  onHome,
  onClose,
  closeLabel
}: ErrorFallbackViewProps) {
  const locale = localeProp ?? resolveSafeLocale();
  const normalizedError = useMemo(() => normalizeError(error), [error]);
  const [copied, setCopied] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [rawOpen, setRawOpen] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => {
    if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current);
  }, []);

  const isChunk = category === 'chunk-mismatch';

  const diagnosticReport = useMemo(
    () => buildDiagnosticReport({
      error: normalizedError,
      scope,
      category,
      componentStack,
      locale
    }),
    [normalizedError, scope, category, componentStack, locale]
  );

  const redactedSummary = useMemo(
    () => redactSensitiveText(normalizedError.message || normalizedError.name || safeTranslate('common.unknownError', locale, '发生未知错误', 'Unknown error')),
    [normalizedError, locale]
  );

  const badgeText = isChunk
    ? safeTranslate('errorBoundary.badge.chunk', locale, '资源已更新', 'Resources Updated')
    : variant === 'root'
      ? safeTranslate('errorBoundary.badge.root', locale, '页面异常', 'Unexpected Error')
      : safeTranslate('errorBoundary.badge.section', locale, '局部降级', 'Isolated Error');

  const resolvedTitle = title ?? (
    isChunk
      ? safeTranslate('errorBoundary.title.chunk', locale, '页面资源已更新，请刷新加载最新版本', 'App resources updated — reload to continue')
      : variant === 'root'
        ? safeTranslate('errorBoundary.title.root', locale, '界面渲染遇到了意外问题', 'Something went wrong while rendering')
        : variant === 'inline'
          ? safeTranslate('errorBoundary.title.inline', locale, '该内容渲染异常', 'Unable to render this item')
          : safeTranslate('errorBoundary.title.section', locale, '当前视图渲染异常', 'This view ran into an error')
  );

  const resolvedDescription = description ?? (
    isChunk
      ? safeTranslate(
          'errorBoundary.desc.chunk',
          locale,
          'AgentDock 已升级到新版本，当前标签页加载旧分包失败。刷新页面即可恢复，你的会话与记录安全保存在服务端。',
          'AgentDock has been updated and an older lazy bundle is no longer available. Reload to continue — your sessions and history are safe on the server.'
        )
      : variant === 'root'
        ? safeTranslate(
            'errorBoundary.desc.root',
            locale,
            '已拦截本次渲染异常以避免白屏。你可以重试渲染、刷新页面或回到首页；会话数据未受影响。',
            'This render error was caught to prevent a blank screen. You can retry, reload, or return home — your sessions remain safe.'
          )
        : safeTranslate(
            'errorBoundary.desc.section',
            locale,
            '异常已隔离在当前区域，不影响侧栏与其他会话。你可以点击重试，或切换到其他页面继续工作。',
            'This error is isolated to this panel so the rest of AgentDock stays usable. Retry here or switch to another view.'
          )
  );

  const retryLabel = safeTranslate('errorBoundary.action.retry', locale, '重试渲染', 'Retry');
  const reloadLabel = safeTranslate('errorBoundary.action.reload', locale, '刷新页面', 'Reload Page');
  const homeLabel = safeTranslate('errorBoundary.action.home', locale, '回到首页', 'Back to Home');
  const copyLabel = copied
    ? safeTranslate('errorBoundary.action.copied', locale, '已复制诊断', 'Copied')
    : safeTranslate('errorBoundary.action.copy', locale, '复制诊断信息', 'Copy Diagnostics');
  const detailsLabel = safeTranslate('errorBoundary.details.toggle', locale, '技术详情（已自动脱敏）', 'Technical details (sanitized)');
  const rawLabel = rawOpen
    ? safeTranslate('errorBoundary.raw.hide', locale, '收起原文', 'Hide raw text')
    : safeTranslate('errorBoundary.raw.show', locale, '查看原文', 'View raw text');
  const resolvedCloseLabel = closeLabel ?? safeTranslate('common.close', locale, '关闭', 'Close');

  const handleReload = () => {
    if (onReload) {
      onReload();
      return;
    }
    if (typeof window !== 'undefined' && window.location) {
      window.location.reload();
    }
  };

  const handleHome = () => {
    if (onHome) {
      onHome();
      return;
    }
    navigateHomeSafely();
  };

  const handleCopy = () => {
    void copyDiagnosticText(diagnosticReport).then(ok => {
      if (!ok) return;
      setCopied(true);
      if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = undefined;
        setCopied(false);
      }, 2_000);
    });
  };

  if (variant === 'inline') {
    return (
      <aside
        role="alert"
        data-testid="error-boundary-inline"
        data-error-scope={scope}
        data-error-category={category}
        className="ui-eb-root ui-eb-inline"
      >
        <div className="ui-eb-inline-head">
          <span aria-hidden="true" className="ui-eb-dot"/>
          <span className="ui-eb-inline-title">{resolvedTitle}</span>
        </div>
        <p className="ui-eb-inline-msg">
          {isChunk
            ? safeTranslate('errorBoundary.desc.inlineChunk', locale, '资源分包已更新，请刷新页面加载最新版本。', 'Bundle assets were updated. Reload to load the latest version.')
            : redactedSummary}
        </p>
        <div className="ui-eb-inline-actions">
          {isChunk ? (
            <button
              type="button"
              data-testid="error-boundary-reload"
              onClick={handleReload}
              className="ui-eb-btn ui-eb-btn-primary ui-eb-btn-sm"
            >
              <RefreshCw size={12}/>
              <span>{reloadLabel}</span>
            </button>
          ) : onRetry ? (
            <button
              type="button"
              data-testid="error-boundary-retry"
              onClick={onRetry}
              className="ui-eb-btn ui-eb-btn-primary ui-eb-btn-sm"
            >
              <RotateCcw size={12}/>
              <span>{retryLabel}</span>
            </button>
          ) : null}
          {!isChunk && (
            <button
              type="button"
              data-testid="error-boundary-reload"
              onClick={handleReload}
              className="ui-eb-btn ui-eb-btn-secondary ui-eb-btn-sm"
            >
              <RefreshCw size={12}/>
              <span>{reloadLabel}</span>
            </button>
          )}
          <button
            type="button"
            data-testid="error-boundary-copy"
            onClick={handleCopy}
            className="ui-eb-btn ui-eb-btn-secondary ui-eb-btn-sm"
          >
            {copied ? <Check size={12}/> : <Copy size={12}/>}
            <span>{copyLabel}</span>
          </button>
          {rawFallbackText && rawFallbackText.trim().length > 0 && (
            <button
              type="button"
              data-testid="error-boundary-raw-toggle"
              onClick={() => setRawOpen(v => !v)}
              className="ui-eb-btn ui-eb-btn-ghost ui-eb-btn-sm"
            >
              <span>{rawLabel}</span>
            </button>
          )}
          {onClose && (
            <button
              type="button"
              data-testid="error-boundary-close"
              onClick={onClose}
              className="ui-eb-btn ui-eb-btn-ghost ui-eb-btn-sm"
            >
              <X size={12}/>
              <span>{resolvedCloseLabel}</span>
            </button>
          )}
        </div>
        {rawOpen && rawFallbackText && (
          <pre data-testid="error-boundary-raw-text" className="ui-eb-pre">
            {rawFallbackText}
          </pre>
        )}
        <div className="ui-eb-details">
          <button
            type="button"
            data-testid="error-boundary-details-toggle"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen(v => !v)}
            className="ui-eb-summary"
          >
            {detailsOpen ? <ChevronDown size={13}/> : <ChevronRight size={13}/>}
            <span>{detailsLabel}</span>
          </button>
          {detailsOpen && (
            <pre data-testid="error-boundary-details" className="ui-eb-pre">
              {diagnosticReport}
            </pre>
          )}
        </div>
      </aside>
    );
  }

  const isRoot = variant === 'root';

  return (
    <div
      role="alert"
      data-testid={isRoot ? 'error-boundary-root' : 'error-boundary-section'}
      data-error-scope={scope}
      data-error-category={category}
      className={`ui-eb-root ${isRoot ? 'ui-eb-page' : modal ? 'ui-eb-modal-wrap' : 'ui-eb-section-wrap'}`}
    >
      <div className={`ui-eb-card ${isRoot ? '' : 'ui-eb-card-section'}`}>
        <div className="ui-eb-badge">
          <span aria-hidden="true" className="ui-eb-dot"/>
          <span>AgentDock · {badgeText}</span>
        </div>

        <h1 className="ui-eb-title">{resolvedTitle}</h1>
        <p className="ui-eb-desc">{resolvedDescription}</p>

        <div className="ui-eb-actions">
          {isChunk ? (
            <button
              type="button"
              data-testid="error-boundary-reload"
              onClick={handleReload}
              className="ui-eb-btn ui-eb-btn-primary"
            >
              <RefreshCw size={14}/>
              <span>{reloadLabel}</span>
            </button>
          ) : onRetry ? (
            <button
              type="button"
              data-testid="error-boundary-retry"
              onClick={onRetry}
              className="ui-eb-btn ui-eb-btn-primary"
            >
              <RotateCcw size={14}/>
              <span>{retryLabel}</span>
            </button>
          ) : null}

          {!isChunk && (
            <button
              type="button"
              data-testid="error-boundary-reload"
              onClick={handleReload}
              className="ui-eb-btn ui-eb-btn-secondary"
            >
              <RefreshCw size={14}/>
              <span>{reloadLabel}</span>
            </button>
          )}

          {isChunk && onRetry && (
            <button
              type="button"
              data-testid="error-boundary-retry"
              onClick={onRetry}
              className="ui-eb-btn ui-eb-btn-secondary"
            >
              <RotateCcw size={14}/>
              <span>{retryLabel}</span>
            </button>
          )}

          {isRoot && (
            <button
              type="button"
              data-testid="error-boundary-home"
              onClick={handleHome}
              className="ui-eb-btn ui-eb-btn-secondary"
            >
              <Home size={14}/>
              <span>{homeLabel}</span>
            </button>
          )}

          {onClose && (
            <button
              type="button"
              data-testid="error-boundary-close"
              onClick={onClose}
              className="ui-eb-btn ui-eb-btn-secondary"
            >
              <X size={14}/>
              <span>{resolvedCloseLabel}</span>
            </button>
          )}

          <button
            type="button"
            data-testid="error-boundary-copy"
            onClick={handleCopy}
            className="ui-eb-btn ui-eb-btn-ghost"
          >
            {copied ? <Check size={14}/> : <Copy size={14}/>}
            <span>{copyLabel}</span>
          </button>
        </div>

        <div className="ui-eb-details">
          <button
            type="button"
            data-testid="error-boundary-details-toggle"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen(v => !v)}
            className="ui-eb-summary"
          >
            {detailsOpen ? <ChevronDown size={13}/> : <ChevronRight size={13}/>}
            <span>{detailsLabel}</span>
          </button>
          {detailsOpen && (
            <pre data-testid="error-boundary-details" className="ui-eb-pre">
              {diagnosticReport}
            </pre>
          )}
        </div>
      </div>
    </div>
  );
}
