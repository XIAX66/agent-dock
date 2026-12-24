import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Code2,
  Copy,
  ExternalLink,
  FileCode2,
  RotateCcw,
  ShieldCheck,
  ShieldOff,
  X
} from 'lucide-react';
import { HoverTooltip } from './HoverTooltip';
import { useBi } from './i18n';
import {
  buildSandboxedHtmlDocument,
  checkHtmlPreviewSize,
  detectHtmlExternalReferences,
  getHtmlPreviewSandboxAttr
} from './html-preview-sandbox';

export interface HtmlFilePreviewProps {
  /** HTML 文本源码内容。 */
  content: string;
  /** 文件字节大小（用于上限保护与展示）。 */
  byteSize?: number;
  /** 文件名（用于无障碍标题）。 */
  filename?: string;
  /** 文件路径（工作区相对路径或本机路径）。 */
  filePath: string;
  /** 服务端沙箱隔离直出路由（允许沙箱内联脚本，opaque origin）。 */
  isolatedTabUrl?: string;
  /** 服务端纯静态沙箱直出路由（禁用脚本，opaque origin）。 */
  isolatedStaticTabUrl?: string;
  /** 外部触发强制重载的序号（例如顶栏点击刷新按钮时递增）。 */
  reloadNonce?: number;
  /** 切换到源码视图的回调。 */
  onSwitchToSource?: () => void;
}

function formatByteSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 回退到选区复制
    }
  }
  if (typeof document === 'undefined') return false;
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

/**
 * 高安全性 HTML 沙箱渲染预览面板：
 * - 通过 `<iframe sandbox="allow-scripts" srcDoc=... referrerPolicy="no-referrer">`（绝不授予 `allow-same-origin`
 *   与 `allow-top-navigation`）以及头部 CSP 注入实现严格 opaque-origin 隔离；
 * - 支持一键切换「JS 已启用 / JS 已禁用（纯静态）」、重置沙箱运行时状态、复制 HTML 源码、
 *   以及通过服务端 `Content-Security-Policy: sandbox` 直出路由在隔离新标签页打开；
 * - 为 iframe 画布显式铺设浅白纸面（`#ffffff`）与边界框，防止暗色主题下透明背景 HTML 文字不可见，
 *   同时保留自定义背景 HTML（如深色页面）的完整视觉呈现。
 */
export function HtmlFilePreview({
  content,
  byteSize,
  filename,
  filePath,
  isolatedTabUrl,
  isolatedStaticTabUrl,
  reloadNonce = 0,
  onSwitchToSource
}: HtmlFilePreviewProps) {
  const L = useBi();
  const [allowScripts, setAllowScripts] = useState(true);
  const [frameNonce, setFrameNonce] = useState(0);
  const [copied, setCopied] = useState(false);
  const [dismissedNoticeFor, setDismissedNoticeFor] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setCopied(false);
  }, [filePath]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const sizeCheck = useMemo(() => checkHtmlPreviewSize(content, byteSize), [content, byteSize]);
  const isEmpty = content.trim().length === 0;
  const externalRefs = useMemo(
    () => (sizeCheck.ok && !isEmpty ? detectHtmlExternalReferences(content) : { relativeRefs: [], remoteRefs: [], totalCount: 0 }),
    [content, sizeCheck.ok, isEmpty]
  );

  const sandboxAttr = getHtmlPreviewSandboxAttr({ allowScripts });
  const srcDoc = useMemo(
    () => (sizeCheck.ok && !isEmpty ? buildSandboxedHtmlDocument(content, { allowScripts }) : ''),
    [content, allowScripts, sizeCheck.ok, isEmpty]
  );

  const noticeKey = `${filePath}:${externalRefs.totalCount}`;
  const showExternalNotice = externalRefs.totalCount > 0 && dismissedNoticeFor !== noticeKey;
  const externalSamples = useMemo(
    () => [...externalRefs.relativeRefs, ...externalRefs.remoteRefs].slice(0, 2).join(', '),
    [externalRefs]
  );

  const openTabHref = allowScripts ? isolatedTabUrl : (isolatedStaticTabUrl ?? isolatedTabUrl);

  const handleCopy = useCallback(async () => {
    const ok = await copyTextToClipboard(content);
    if (!ok) return;
    setCopied(true);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopied(false), 1800);
  }, [content]);

  const frameTitle = filename
    ? L(`${filename} 的 HTML 沙箱预览`, `Sandboxed HTML preview of ${filename}`)
    : L('HTML 沙箱预览', 'Sandboxed HTML preview');

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-white" data-testid="html-file-preview">
      {/* 紧凑沙箱状态与操作条：桌面单行，390px 移动端可自然收拢不裁切 */}
      <div
        className="flex shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-zinc-200 bg-zinc-50/70 px-2.5 py-1.5 text-[11px]"
        data-testid="html-preview-toolbar"
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <span
            data-testid="html-sandbox-badge"
            className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 font-medium ${
              allowScripts
                ? 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:text-emerald-300'
                : 'border-amber-200 bg-amber-50 text-amber-800 dark:text-amber-200'
            }`}
          >
            {allowScripts ? <ShieldCheck size={11} /> : <ShieldOff size={11} />}
            <span>{allowScripts ? L('严格沙箱', 'Sandboxed') : L('纯静态沙箱', 'Static Sandbox')}</span>
          </span>
          <span className="hidden min-w-0 truncate font-mono text-zinc-500 sm:inline" title={filePath}>
            {filePath}
          </span>
          <span className="shrink-0 font-mono tabular-nums text-zinc-400">
            {formatByteSize(sizeCheck.bytes)}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <HoverTooltip
            content={
              allowScripts
                ? L(
                    '已启用沙箱内联脚本（隔离源，无法访问主应用存储与接口）；点击切换为纯静态模式',
                    'Sandboxed inline scripts enabled (opaque origin, isolated from app storage & APIs); click for static mode'
                  )
                : L(
                    '脚本已禁用（纯静态模式）；点击恢复沙箱内联脚本',
                    'Scripts disabled (static mode); click to enable sandboxed inline scripts'
                  )
            }
          >
            <button
              type="button"
              data-testid="html-preview-scripts-toggle"
              aria-pressed={allowScripts}
              aria-label={allowScripts ? L('禁用沙箱脚本', 'Disable sandbox scripts') : L('启用沙箱脚本', 'Enable sandbox scripts')}
              onClick={() => setAllowScripts(enabled => !enabled)}
              className={`inline-flex h-6 items-center gap-1 rounded border px-2 text-[11px] font-medium transition-colors ${
                allowScripts
                  ? 'border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-100 hover:text-zinc-900'
                  : 'border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100 dark:text-amber-200'
              }`}
            >
              <span>{allowScripts ? L('JS 开', 'JS On') : L('JS 关', 'JS Off')}</span>
            </button>
          </HoverTooltip>

          <HoverTooltip content={copied ? L('已复制源码', 'Source copied') : L('复制 HTML 源码', 'Copy HTML source')}>
            <button
              type="button"
              data-testid="html-preview-copy-btn"
              aria-label={copied ? L('已复制源码', 'Source copied') : L('复制 HTML 源码', 'Copy HTML source')}
              onClick={() => { void handleCopy(); }}
              className="grid h-6 w-6 place-items-center rounded text-zinc-500 transition-colors hover:bg-zinc-200/70 hover:text-zinc-900"
            >
              {copied ? <Check size={12} className="text-emerald-600 dark:text-emerald-400" /> : <Copy size={12} />}
            </button>
          </HoverTooltip>

          {openTabHref && sizeCheck.ok && !isEmpty && (
            <HoverTooltip content={L('在隔离新标签页打开（沙箱源，无法访问主应用）', 'Open in isolated new tab (sandboxed origin)')}>
              <a
                href={openTabHref}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="html-preview-open-tab"
                aria-label={L('在隔离新标签页打开', 'Open in isolated new tab')}
                className="grid h-6 w-6 place-items-center rounded text-zinc-500 transition-colors hover:bg-zinc-200/70 hover:text-zinc-900"
              >
                <ExternalLink size={12} />
              </a>
            </HoverTooltip>
          )}

          <HoverTooltip content={L('重置沙箱预览', 'Reload sandbox preview')}>
            <button
              type="button"
              data-testid="html-preview-reload-btn"
              aria-label={L('重置沙箱预览', 'Reload sandbox preview')}
              disabled={!sizeCheck.ok || isEmpty}
              onClick={() => setFrameNonce(n => n + 1)}
              className="grid h-6 w-6 place-items-center rounded text-zinc-500 transition-colors hover:bg-zinc-200/70 hover:text-zinc-900 disabled:opacity-40"
            >
              <RotateCcw size={12} />
            </button>
          </HoverTooltip>
        </div>
      </div>

      {/* 外部/相对资源降级提示（仅检测到引用时展示） */}
      {showExternalNotice && (
        <div
          data-testid="html-preview-external-notice"
          className="flex shrink-0 items-start gap-2 border-b border-amber-200 bg-amber-50 px-3 py-1.5 text-[11px] leading-4 text-amber-800 dark:text-amber-200"
        >
          <AlertTriangle size={13} className="mt-0.5 shrink-0" />
          <span className="min-w-0 flex-1">
            {externalRefs.relativeRefs.length > 0 && externalRefs.remoteRefs.length > 0
              ? L(
                  `检测到 ${externalRefs.totalCount} 处相对路径与外链资源（如 ${externalSamples}），隔离沙箱已阻断外部加载；内联样式与脚本正常渲染。`,
                  `Detected ${externalRefs.totalCount} relative & external asset reference(s) (e.g. ${externalSamples}) blocked by the isolated sandbox; inline styles and scripts render normally.`
                )
              : externalRefs.relativeRefs.length > 0
                ? L(
                    `检测到 ${externalRefs.relativeRefs.length} 处同目录/相对资源引用（如 ${externalSamples}），隔离沙箱无法直接加载本地相对文件；建议内联为单文件 HTML 或切换源码查看。`,
                    `Detected ${externalRefs.relativeRefs.length} relative asset reference(s) (e.g. ${externalSamples}) unavailable inside the isolated sandbox; inline assets into a single HTML file or switch to Source view.`
                  )
                : L(
                    `检测到 ${externalRefs.remoteRefs.length} 处外链资源引用（如 ${externalSamples}），沙箱 CSP 已拦截外连请求以保护隐私与安全。`,
                    `Detected ${externalRefs.remoteRefs.length} external asset reference(s) (e.g. ${externalSamples}) blocked by sandbox CSP for privacy and security.`
                  )}
          </span>
          <HoverTooltip content={L('关闭提示', 'Dismiss notice')}>
            <button
              type="button"
              aria-label={L('关闭提示', 'Dismiss notice')}
              onClick={() => setDismissedNoticeFor(noticeKey)}
              className="grid h-5 w-5 shrink-0 place-items-center rounded text-amber-700 transition-colors hover:bg-amber-200/60 dark:text-amber-200"
            >
              <X size={11} />
            </button>
          </HoverTooltip>
        </div>
      )}

      {/* 主体：体积上限保护 / 空文件态 / 严格沙箱 iframe 画布 */}
      {!sizeCheck.ok ? (
        <div
          data-testid="html-preview-too-large"
          className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center"
        >
          <div className="grid h-10 w-10 place-items-center rounded-full border border-amber-200 bg-amber-50 text-amber-700 dark:text-amber-300">
            <AlertTriangle size={18} />
          </div>
          <div className="max-w-sm space-y-1">
            <div className="text-[13px] font-medium text-zinc-800">
              {L('HTML 文件体积超过预览上限', 'HTML file exceeds preview size limit')}
            </div>
            <p className="text-[12px] leading-5 text-zinc-500">
              {L(
                `当前文件 ${formatByteSize(sizeCheck.bytes)}，超过 ${formatByteSize(sizeCheck.maxBytes)} 安全渲染限制，已跳过渲染以避免页面卡顿。`,
                `This file is ${formatByteSize(sizeCheck.bytes)}, exceeding the ${formatByteSize(sizeCheck.maxBytes)} safe rendering limit.`
              )}
            </p>
          </div>
          {onSwitchToSource && (
            <button
              type="button"
              onClick={onSwitchToSource}
              className="inline-flex items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-3 py-1.5 text-[12px] font-medium text-zinc-700 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
            >
              <Code2 size={13} />
              <span>{L('查看源码', 'View Source')}</span>
            </button>
          )}
        </div>
      ) : isEmpty ? (
        <div
          data-testid="html-preview-empty"
          className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center"
        >
          <div className="grid h-10 w-10 place-items-center rounded-full border border-zinc-200 bg-zinc-50 text-zinc-400">
            <FileCode2 size={18} />
          </div>
          <div className="space-y-1">
            <div className="text-[13px] font-medium text-zinc-700">
              {L('空 HTML 文件', 'Empty HTML file')}
            </div>
            <p className="text-[12px] text-zinc-500">
              {L('文件内容为空，暂无可渲染的 HTML 节点。', 'This HTML file is empty and has no content to render.')}
            </p>
          </div>
          {onSwitchToSource && (
            <button
              type="button"
              onClick={onSwitchToSource}
              className="inline-flex items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-3 py-1.5 text-[12px] font-medium text-zinc-700 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
            >
              <Code2 size={13} />
              <span>{L('查看源码', 'View Source')}</span>
            </button>
          )}
        </div>
      ) : (
        <div
          data-testid="html-preview-canvas-shell"
          className="flex min-h-0 flex-1 flex-col bg-zinc-100/70 p-1.5 sm:p-2"
        >
          {/* 显式纯白画布（不走暗色反转的 --surface），保证暗色主题下未声明背景色的 HTML 仍具清晰对比度；
              若 HTML 自身声明了深色背景则会自然覆盖画布底层。 */}
          <div
            data-testid="html-preview-canvas"
            className="min-h-[240px] flex-1 overflow-hidden rounded-md border border-zinc-200 shadow-sm dark:border-zinc-400/70"
            style={{ backgroundColor: '#ffffff' }}
          >
            <iframe
              key={`${filePath}:${allowScripts ? 'js' : 'static'}:${reloadNonce}:${frameNonce}`}
              data-testid="html-preview-iframe"
              data-sandbox-mode={allowScripts ? 'scripts' : 'static'}
              title={frameTitle}
              sandbox={sandboxAttr}
              referrerPolicy="no-referrer"
              srcDoc={srcDoc}
              className="block h-full w-full border-0"
              style={{ backgroundColor: '#ffffff', colorScheme: 'light' }}
            />
          </div>
        </div>
      )}
    </div>
  );
}
