import { forwardRef, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Switch } from 'antd';
import {
  Check,
  Copy,
  Download,
  Hash,
  ImageDown,
  LoaderCircle,
  Moon,
  Sun,
  X
} from 'lucide-react';
import { AgentIcon } from './AgentIcon';
import { KittenMark } from './BrandLogo';
import { applyBalancedTableColumnWidths } from './context-menu/table-export';
import { HoverTooltip } from './HoverTooltip';
import { useBi } from './i18n';
import { MarkdownContent } from './MarkdownContent';
import {
  buildSelectionExportFilename,
  type SelectionExportPayload
} from './selection-image-export';
import { ShareImageWidthControl } from './ShareImageWidthControl';
import {
  clampShareImageWidth,
  detectMarkdownTableWidthHint,
  loadSavedShareImageWidth,
  matchShareImageWidthPreset,
  resolvePresetWidthPx,
  resolveShareImageWidthTier,
  saveShareImageWidth,
  type ShareImageWidthPresetId
} from './share-image-width';
import { useResolvedTheme } from './themes';
import type { TraceShareCardTheme } from './trace-image-export-model';
import {
  copyPngBlobToClipboard,
  downloadPngBlob,
  isRasterizeAbortError,
  rasterizeShareCardToBlob
} from './trace-image-rasterize';
import { SlidingSegmented } from './ui-controls';
import { useModalFocusTrap } from './useModalFocusTrap';
import './TraceShareCard.css';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export type SelectionCardWidthMode = ShareImageWidthPresetId | 'custom';

export interface SelectionSnippetShareCardProps {
  sessionId?: string;
  sessionTitle: string;
  agentId?: string;
  agentName?: string;
  modelLabel?: string;
  markdown: string;
  cardTheme: TraceShareCardTheme;
  widthMode?: SelectionCardWidthMode;
  widthPx?: number;
  showMeta: boolean;
  enableRichBlocks?: boolean;
}

/**
 * 局部划词选中片段分享卡：
 * 复用 TraceShareCard 的独立亮/暗主题变量、边框质感与静态防裁切排版，
 * 让单段结论、表格、列表或代码片段也能直接输出边界清晰的卡片图片。
 */
export const SelectionSnippetShareCard = forwardRef<HTMLDivElement, SelectionSnippetShareCardProps>(
  function SelectionSnippetShareCard(
    {
      sessionId,
      sessionTitle,
      agentId,
      agentName,
      modelLabel,
      markdown,
      cardTheme,
      widthMode = 'standard',
      widthPx,
      showMeta,
      enableRichBlocks = true
    },
    forwardedRef
  ) {
    const L = useBi();
    const localCardRef = useRef<HTMLDivElement | null>(null);
    const setCardNode = useCallback((node: HTMLDivElement | null) => {
      localCardRef.current = node;
      if (typeof forwardedRef === 'function') forwardedRef(node);
      else if (forwardedRef) forwardedRef.current = node;
    }, [forwardedRef]);

    const wordmarkSrc = cardTheme === 'dark' ? '/brand/wordmark-dark.svg' : '/brand/wordmark-light.svg';
    const frameWidth = typeof widthPx === 'number'
      ? clampShareImageWidth(widthPx)
      : resolvePresetWidthPx(widthMode);
    const effectiveMode: SelectionCardWidthMode = typeof widthPx === 'number'
      ? (matchShareImageWidthPreset(frameWidth) ?? 'custom')
      : widthMode;
    const widthTier = resolveShareImageWidthTier(frameWidth);

    useIsomorphicLayoutEffect(() => {
      const innerWidth = Math.max(240, frameWidth - 98);
      applyBalancedTableColumnWidths(localCardRef.current, innerWidth);
    }, [frameWidth, markdown]);

    return (
      <div
        ref={setCardNode}
        data-testid="selection-share-card"
        data-card-theme={cardTheme}
        data-card-width={effectiveMode}
        data-card-width-px={frameWidth}
        data-card-width-tier={widthTier}
        style={{ width: `${frameWidth}px` }}
        className="ui-share-card-scope ui-share-card-frame shrink-0"
      >
        <div className="ui-share-card-surface">
          {showMeta && (
            <header
              data-testid="selection-share-card-header"
              className="flex items-center justify-between gap-3 border-b border-zinc-200/80 px-6 py-3.5"
            >
              <div className="flex min-w-0 items-center gap-2">
                <span className="grid h-5 w-5 shrink-0 place-items-center rounded-md bg-zinc-100 text-zinc-500">
                  <Hash size={11.5} strokeWidth={2.4}/>
                </span>
                <span className="truncate text-[13.5px] font-semibold tracking-[-.015em] text-zinc-900">
                  {sessionTitle}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1.5 text-[11px] text-zinc-500">
                {agentName && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-zinc-200/90 bg-zinc-50 px-2 py-0.5 font-medium text-zinc-700">
                    {agentId && <AgentIcon agentId={agentId} size={12}/>}
                    <span className="max-w-[120px] truncate">{agentName}</span>
                  </span>
                )}
                {modelLabel && (
                  <span className="max-w-[160px] truncate rounded-full border border-zinc-200/90 bg-zinc-50 px-2 py-0.5 font-mono text-[10.5px] text-zinc-600">
                    {modelLabel}
                  </span>
                )}
              </div>
            </header>
          )}

          <div
            data-testid="selection-share-card-body"
            className="px-6 py-5"
          >
            <div className="markdown text-[14.5px] leading-[1.7] text-zinc-800">
              <MarkdownContent
                sessionId={sessionId}
                staticExport
                themeMode={cardTheme}
                enableRichBlocks={enableRichBlocks}
              >
                {markdown}
              </MarkdownContent>
            </div>
          </div>

          {showMeta && (
            <footer
              data-testid="selection-share-card-footer"
              className="flex items-center justify-between gap-3 border-t border-zinc-200/80 bg-zinc-50/55 px-6 py-3"
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <KittenMark size={22}/>
                <div className="min-w-0">
                  <img
                    src={wordmarkSrc}
                    alt="AgentDock"
                    height={12}
                    width={88}
                    draggable={false}
                    className="ui-pixelated block h-[12px] w-auto object-contain object-left select-none"
                  />
                  <div className="mt-0.5 truncate text-[10.5px] leading-4 text-zinc-500">
                    {L('本地优先 AI Agent 工作台', 'Local-first Agent Workspace')}
                  </div>
                </div>
              </div>
              <span className="shrink-0 rounded-full border border-zinc-200/80 bg-white/80 px-2 py-0.5 text-[10.5px] font-medium text-zinc-500">
                {L('精选片段', 'Excerpt')}
              </span>
            </footer>
          )}
        </div>
      </div>
    );
  }
);

export interface SelectionImageExportDialogProps {
  sessionId?: string;
  sessionTitle: string;
  agentId?: string;
  agentName?: string;
  modelLabel?: string;
  enableRichBlocks?: boolean;
  initialWidthPx?: number;
  payload: SelectionExportPayload;
  onExported?(message: string): void;
  onClose(): void;
}

export function SelectionImageExportDialog({
  sessionId,
  sessionTitle,
  agentId,
  agentName,
  modelLabel,
  enableRichBlocks = true,
  initialWidthPx,
  payload,
  onExported,
  onClose
}: SelectionImageExportDialogProps) {
  const L = useBi();
  const appTheme = useResolvedTheme();
  const [cardTheme, setCardTheme] = useState<TraceShareCardTheme>(appTheme);
  const [cardWidthPx, setCardWidthPx] = useState<number>(() =>
    typeof initialWidthPx === 'number'
      ? clampShareImageWidth(initialWidthPx)
      : loadSavedShareImageWidth()
  );
  const [showMeta, setShowMeta] = useState(true);
  const [busyAction, setBusyAction] = useState<'copy' | 'download' | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const panelRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const handleClose = useCallback(() => {
    abortRef.current?.abort();
    onClose();
  }, [onClose]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  useModalFocusTrap({
    panel: panelRef,
    initial: closeBtnRef,
    dismissible: busyAction === null,
    onDismiss: handleClose
  });

  const markdown = payload.markdown.trim() || payload.plainText.trim();
  const tableWidthHint = useMemo(() => detectMarkdownTableWidthHint([markdown]), [markdown]);

  const handleWidthChange = useCallback((nextWidthPx: number) => {
    const clamped = clampShareImageWidth(nextWidthPx);
    setCardWidthPx(clamped);
    saveShareImageWidth(clamped);
    setStatusMessage(null);
  }, []);

  const renderCardBlob = useCallback(async () => {
    const node = cardRef.current;
    if (!node) throw new Error(L('卡片尚未就绪，请稍候重试。', 'Share card is not ready yet.'));
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const backgroundColor = cardTheme === 'dark' ? '#121316' : '#f3f4f7';
    return rasterizeShareCardToBlob(node, {
      scale: 2,
      backgroundColor,
      signal: controller.signal
    });
  }, [L, cardTheme]);

  const handleDownload = useCallback(async () => {
    if (busyAction || !markdown) return;
    setBusyAction('download');
    setStatusMessage(null);
    try {
      const rendered = await renderCardBlob();
      const filename = buildSelectionExportFilename(sessionTitle);
      downloadPngBlob(rendered.blob, filename);
      const msg = L(
        `已下载选中片段 PNG（${rendered.width} × ${rendered.height}）`,
        `Downloaded excerpt PNG (${rendered.width} × ${rendered.height})`
      );
      setStatusMessage({ kind: 'success', text: msg });
      onExported?.(msg);
    } catch (error) {
      if (isRasterizeAbortError(error)) return;
      setStatusMessage({
        kind: 'error',
        text: error instanceof Error ? error.message : L('图片生成失败，请重试。', 'Failed to generate image.')
      });
    } finally {
      setBusyAction(null);
    }
  }, [busyAction, L, markdown, onExported, renderCardBlob, sessionTitle]);

  const handleCopy = useCallback(async () => {
    if (busyAction || !markdown) return;
    setBusyAction('copy');
    setStatusMessage(null);
    try {
      const rendered = await renderCardBlob();
      const copied = await copyPngBlobToClipboard(rendered.blob);
      if (copied.ok) {
        const msg = L(
          `图片已复制到剪贴板（${rendered.width} × ${rendered.height}）`,
          `Image copied to clipboard (${rendered.width} × ${rendered.height})`
        );
        setStatusMessage({ kind: 'success', text: msg });
        onExported?.(msg);
        return;
      }
      // 浏览器不支持或权限受限时自动回退为触发 PNG 下载，确保用户一次点击即可拿到图片。
      const filename = buildSelectionExportFilename(sessionTitle);
      downloadPngBlob(rendered.blob, filename);
      const fallbackMsg = L(
        '当前环境不支持直接复制图片，已自动下载 PNG 文件',
        'Clipboard image copy is unavailable here; downloaded PNG instead.'
      );
      setStatusMessage({ kind: 'success', text: fallbackMsg });
      onExported?.(fallbackMsg);
    } catch (error) {
      if (isRasterizeAbortError(error)) return;
      setStatusMessage({
        kind: 'error',
        text: error instanceof Error ? error.message : L('图片导出失败，请重试。', 'Failed to export image.')
      });
    } finally {
      setBusyAction(null);
    }
  }, [busyAction, L, markdown, onExported, renderCardBlob, sessionTitle]);

  const dialog = (
    <div
      data-testid="selection-image-export-dialog"
      className="fixed inset-0 z-50 flex items-center justify-center p-0 sm:p-4"
    >
      <div
        aria-hidden="true"
        onClick={() => { if (!busyAction) handleClose(); }}
        className="ui-backdrop fixed inset-0 bg-black/35 backdrop-blur-[2px]"
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={L('导出选中片段为图片', 'Export Selection as Image')}
        className="ui-dialog relative z-10 flex h-[100dvh] w-full max-w-none flex-col overflow-hidden bg-white shadow-[0_24px_72px_rgba(0,0,0,.22)] sm:h-auto sm:max-h-[calc(100dvh-2rem)] sm:max-w-[min(94vw,1120px)] sm:rounded-2xl sm:border sm:border-zinc-200"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-zinc-200/80 px-4 py-3 sm:px-5">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl border border-zinc-200/90 bg-zinc-50 text-zinc-700">
              <ImageDown size={15}/>
            </span>
            <div className="min-w-0">
              <h2 className="truncate text-[14.5px] font-semibold tracking-[-.01em] text-zinc-900">
                {L('导出选中片段为图片', 'Export Selection as Image')}
              </h2>
              <p className="truncate text-[11.5px] text-zinc-500">
                {L('保留原有 Markdown 排版与代码高亮，输出 @2x 高清 PNG', 'Preserves Markdown formatting & syntax highlighting at @2x PNG')}
              </p>
            </div>
          </div>
          <HoverTooltip content={L('关闭', 'Close')}>
            <button
              ref={closeBtnRef}
              type="button"
              aria-label={L('关闭', 'Close')}
              disabled={busyAction !== null}
              onClick={handleClose}
              className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40"
            >
              <X size={16}/>
            </button>
          </HoverTooltip>
        </div>

        {/* Compact Controls Bar */}
        <div className="flex shrink-0 flex-col gap-2.5 border-b border-zinc-200/70 bg-zinc-50/75 px-4 py-2.5 sm:px-5">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <SlidingSegmented<TraceShareCardTheme>
                ariaLabel={L('卡片主题', 'Card theme')}
                size="xs"
                value={cardTheme}
                onChange={setCardTheme}
                options={[
                  { value: 'light', label: <><Sun size={11.5}/><span>{L('浅色', 'Light')}</span></> },
                  { value: 'dark', label: <><Moon size={11.5}/><span>{L('深色', 'Dark')}</span></> }
                ]}
              />
              <span
                data-testid="selection-export-spec-badge"
                className="rounded-full border border-zinc-200 bg-white px-2 py-0.5 font-mono text-[10.5px] tabular-nums text-zinc-500"
              >
                {cardWidthPx}px · @2x PNG
              </span>
            </div>
            <label className="flex cursor-pointer items-center gap-2 text-[12px] font-medium text-zinc-600 select-none">
              <span>{L('显示元信息', 'Show Meta')}</span>
              <Switch
                className="shrink-0"
                size="small"
                checked={showMeta}
                aria-label={L('显示元信息', 'Show Meta')}
                data-testid="selection-export-toggle-meta"
                onChange={setShowMeta}
              />
            </label>
          </div>
          <ShareImageWidthControl
            widthPx={cardWidthPx}
            onChangeWidthPx={handleWidthChange}
            tableHint={tableWidthHint}
            layout="bar"
            testIdPrefix="selection-width"
          />
        </div>

        {/* Live Card Preview Stage */}
        <div className="min-h-0 flex-1 overflow-auto bg-zinc-100/80 px-4 py-5 sm:px-6">
          <div className="mx-auto flex w-fit min-w-full justify-center">
            <SelectionSnippetShareCard
              ref={cardRef}
              sessionId={sessionId}
              sessionTitle={sessionTitle}
              agentId={agentId}
              agentName={agentName}
              modelLabel={modelLabel}
              markdown={markdown}
              cardTheme={cardTheme}
              widthPx={cardWidthPx}
              showMeta={showMeta}
              enableRichBlocks={enableRichBlocks}
            />
          </div>
        </div>

        {/* Footer Actions */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-t border-zinc-200/80 bg-white px-4 py-3 sm:px-5">
          <div className="min-w-0 flex-1 text-[12px]">
            {statusMessage ? (
              <span
                role="status"
                data-testid="selection-export-status"
                className={`inline-flex items-center gap-1.5 font-medium ${
                  statusMessage.kind === 'error' ? 'text-red-600' : 'text-emerald-700'
                }`}
              >
                {statusMessage.kind === 'success' && <Check size={13.5} className="shrink-0"/>}
                <span className="truncate">{statusMessage.text}</span>
              </span>
            ) : (
              <span className="text-zinc-400">
                {L('可切换浅/深色或宽度后直接复制或下载', 'Switch theme or width, then copy or download PNG')}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              data-testid="selection-export-download-btn"
              disabled={busyAction !== null || !markdown}
              onClick={() => void handleDownload()}
              className="ui-press inline-flex h-8 items-center gap-1.5 rounded-xl border border-zinc-200/90 bg-white px-3.5 text-[12.5px] font-medium text-zinc-700 transition-colors hover:bg-zinc-50 hover:text-zinc-900 disabled:cursor-not-allowed disabled:opacity-45"
            >
              {busyAction === 'download'
                ? <LoaderCircle size={13.5} className="animate-spin"/>
                : <Download size={13.5}/>}
              <span>{L('下载 PNG', 'Download PNG')}</span>
            </button>
            <button
              type="button"
              data-testid="selection-export-copy-btn"
              disabled={busyAction !== null || !markdown}
              onClick={() => void handleCopy()}
              className="ui-press inline-flex h-8 items-center gap-1.5 rounded-xl bg-accent px-4 text-[12.5px] font-medium text-accent-fg shadow-[0_1px_2px_rgba(0,0,0,.14)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
            >
              {busyAction === 'copy'
                ? <LoaderCircle size={13.5} className="animate-spin"/>
                : <Copy size={13.5}/>}
              <span>{L('复制图片', 'Copy Image')}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  if (typeof document === 'undefined') return dialog;
  return createPortal(dialog, document.body);
}

export default SelectionImageExportDialog;
