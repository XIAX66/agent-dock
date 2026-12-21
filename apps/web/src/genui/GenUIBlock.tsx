import {
  Component,
  memo,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ErrorInfo,
  type ReactNode
} from 'react';
import {
  AlertTriangle,
  Check,
  Code2,
  Copy,
  Eye,
  Maximize2,
  RotateCcw,
  Sparkles,
  X
} from 'lucide-react';
import {
  parseGenUI,
  type GenUIInputFormat,
  type GenUIProtocol
} from '@agent-dock/agent-dock-shared/genui';
import { HoverTooltip } from '../HoverTooltip';
import { useBi } from '../i18n';
import { useActiveShellMode } from '../mobile/shell-mode';
import { useMobileSheetStore } from '../mobile/sheet-store';
import { copyTextToClipboard } from '../rich-markdown/export-utils';
import { GenUINodeView, type GenUIRenderContext } from './GenUICatalog';
import {
  computeGenUiSurfaceKey,
  getGenUiUserOverrides,
  hasDirtyGenUiState,
  resetGenUiStateValues,
  subscribeGenUiSurface
} from './state-store';
import './genui.css';

export interface GenUIBlockProps {
  code: string;
  format: GenUIInputFormat;
  sessionId?: string;
  isStreaming?: boolean;
  themeMode?: 'light' | 'dark';
  staticExport?: boolean;
  followUpDisabled?: boolean;
  followUpDisabledReason?: string;
  onFollowUp?: (message: string) => void;
  /** Internal flag when mounted inside fullscreen modal or mobile singleton SheetHost. */
  fullscreen?: boolean;
  /** Explicit surface key override (used to bind fullscreen sheet state to inline block). */
  surfaceKeyOverride?: string;
}

class GenUIErrorBoundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Gracefully fall back to source view without disrupting the chat timeline.
  }

  render() {
    if (this.state.hasError) return this.props.fallback;
    return this.props.children;
  }
}

function protocolBadgeLabel(protocol: GenUIProtocol): string {
  switch (protocol) {
    case 'a2ui-openui':
      return 'A2UI · OpenUI';
    case 'a2ui-v1':
      return 'A2UI v1.0';
    case 'a2ui-express':
      return 'A2UI Express';
    default:
      return 'OpenUI';
  }
}

/**
 * Lazy-loaded Generative UI surface container (`builtin:gen-ui`).
 * - Incremental streaming parse with anti-snap-back `$state` preservation;
 * - Strict whitelisted AgentDock v2 components with 20-theme light/dark support;
 * - Mobile fullscreen uses singleton `useMobileSheetStore` (`z-[70]`) without stacked sheets;
 * - Never mimics authoritative ConfirmAction / AskUserQuestion decision cards.
 */
const GenUIBlock = memo(function GenUIBlock({
  code,
  format,
  sessionId,
  isStreaming = false,
  themeMode,
  staticExport = false,
  followUpDisabled = false,
  followUpDisabledReason,
  onFollowUp,
  fullscreen = false,
  surfaceKeyOverride
}: GenUIBlockProps) {
  const L = useBi();
  const isPhone = useActiveShellMode() === 'phone';
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [desktopModalOpen, setDesktopModalOpen] = useState(false);

  const surfaceKey = useMemo(
    () => surfaceKeyOverride ?? computeGenUiSurfaceKey(sessionId, format, code),
    [surfaceKeyOverride, sessionId, format, code]
  );

  // Subscribe to external surface store mutations (keeps inline & fullscreen sheet synced with zero snap-back).
  const [version, setVersion] = useState(0);
  const externalTick = useSyncExternalStore(
    cb =>
      subscribeGenUiSurface(surfaceKey, () => {
        setVersion(v => v + 1);
        cb();
      }),
    () => version,
    () => 0
  );

  const userOverrides = useMemo(() => {
    void externalTick;
    return getGenUiUserOverrides(surfaceKey);
  }, [surfaceKey, externalTick]);

  const isDirty = useMemo(() => {
    void externalTick;
    return hasDirtyGenUiState(surfaceKey);
  }, [surfaceKey, externalTick]);

  const ir = useMemo(
    () =>
      parseGenUI(code, format, {
        isStreaming,
        state: userOverrides
      }),
    [code, format, isStreaming, userOverrides]
  );

  useEffect(() => {
    if (!desktopModalOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setDesktopModalOpen(false);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [desktopModalOpen]);

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(code);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1_500);
    }
  };

  const handleOpenFullscreen = () => {
    if (isPhone) {
      useMobileSheetStore.getState().openSheet({
        id: `genui-sheet-${surfaceKey}`,
        title: L('生成式视图', 'Generative View'),
        subtitle: protocolBadgeLabel(ir.protocol),
        detent: 'full',
        expandable: true,
        testId: 'genui-mobile-sheet',
        content: (
          <div className="px-3 pb-6 pt-2">
            <GenUIBlock
              code={code}
              format={format}
              sessionId={sessionId}
              isStreaming={isStreaming}
              themeMode={themeMode}
              followUpDisabled={followUpDisabled}
              followUpDisabledReason={followUpDisabledReason}
              onFollowUp={msg => {
                useMobileSheetStore.getState().closeSheet();
                onFollowUp?.(msg);
              }}
              fullscreen
              surfaceKeyOverride={surfaceKey}
            />
          </div>
        )
      });
      return;
    }
    setDesktopModalOpen(true);
  };

  const renderCtx: GenUIRenderContext = useMemo(
    () => ({
      surfaceKey,
      themeMode,
      staticExport,
      followUpDisabled,
      followUpDisabledReason,
      onFollowUp,
      stateVersion: externalTick
    }),
    [surfaceKey, themeMode, staticExport, followUpDisabled, followUpDisabledReason, onFollowUp, externalTick]
  );

  const sourceFallback = (
    <pre
      className="m-0 overflow-x-auto bg-[rgb(var(--code-bg))] p-3.5 font-mono text-[12px] leading-5 text-zinc-700"
      data-testid="genui-source-view"
    >
      <code>{code}</code>
    </pre>
  );

  const failedWithoutRoot = !ir.root && !isStreaming;

  return (
    <>
      <div
        className={`ui-genui-root ${fullscreen ? 'ui-genui-root--fullscreen' : ''} ${staticExport ? '' : '[contain:layout_paint]'}`}
        data-testid={fullscreen ? 'genui-surface-fullscreen' : 'genui-surface'}
        data-genui-protocol={ir.protocol}
        data-genui-streaming={isStreaming || ir.partial ? 'true' : 'false'}
      >
        {!fullscreen && (
          <div className="ui-genui-topbar">
            <div className="ui-genui-brand">
              <Sparkles size={12} className="shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
              <span>{L('生成式视图', 'Generative View')}</span>
              <span className="ui-genui-protocol-tag">{protocolBadgeLabel(ir.protocol)}</span>
              {(isStreaming || ir.partial) && (
                <span className="inline-flex items-center gap-1 text-[11px] text-zinc-400">
                  <span className="ui-genui-live-dot" aria-hidden="true" />
                  <span>{L('生成中', 'Streaming')}</span>
                </span>
              )}
            </div>

            {!staticExport && (
              <div className="ui-genui-toolbar">
                {isDirty && (
                  <HoverTooltip content={L('重置本地交互参数', 'Reset local controls')}>
                    <button
                      type="button"
                      data-testid="genui-reset-state"
                      onClick={() => resetGenUiStateValues(surfaceKey)}
                      className="ui-genui-tool-btn"
                      aria-label={L('重置参数', 'Reset')}
                    >
                      <RotateCcw size={12} />
                      <span className="hidden sm:inline">{L('重置', 'Reset')}</span>
                    </button>
                  </HoverTooltip>
                )}
                <HoverTooltip content={showSource ? L('返回视图', 'View UI') : L('查看源码', 'View source')}>
                  <button
                    type="button"
                    data-testid="genui-toggle-source"
                    data-active={showSource ? 'true' : 'false'}
                    aria-pressed={showSource}
                    onClick={() => setShowSource(prev => !prev)}
                    className="ui-genui-tool-btn"
                    aria-label={showSource ? L('返回视图', 'View UI') : L('查看源码', 'View source')}
                  >
                    {showSource ? <Eye size={12} /> : <Code2 size={12} />}
                    <span className="hidden sm:inline">{showSource ? L('视图', 'View') : L('源码', 'Source')}</span>
                  </button>
                </HoverTooltip>
                <HoverTooltip content={copied ? L('已复制', 'Copied') : L('复制源码', 'Copy source')}>
                  <button
                    type="button"
                    data-testid="genui-copy-source"
                    onClick={() => void handleCopy()}
                    className="ui-genui-tool-btn"
                    aria-label={copied ? L('已复制', 'Copied') : L('复制源码', 'Copy source')}
                  >
                    {copied ? <Check size={12} className="text-emerald-600" /> : <Copy size={12} />}
                  </button>
                </HoverTooltip>
                {ir.root && (
                  <HoverTooltip content={L('全屏交互', 'Expand view')}>
                    <button
                      type="button"
                      data-testid="genui-expand"
                      onClick={handleOpenFullscreen}
                      className="ui-genui-tool-btn"
                      aria-label={L('全屏交互', 'Expand view')}
                    >
                      <Maximize2 size={12} />
                    </button>
                  </HoverTooltip>
                )}
              </div>
            )}
          </div>
        )}

        {showSource ? (
          sourceFallback
        ) : failedWithoutRoot ? (
          <div data-testid="genui-fallback">
            <div className="flex items-center gap-1.5 border-b border-zinc-200/70 bg-amber-50/60 px-3 py-1.5 text-[11.5px] text-amber-800 dark:text-amber-300">
              <AlertTriangle size={12} className="shrink-0" />
              <span>{L('视图语法未完整解析，已安全降级为源码展示', 'View syntax incomplete; safely degraded to source view')}</span>
            </div>
            {sourceFallback}
          </div>
        ) : !ir.root ? (
          <div className="ui-genui-body" data-testid="genui-streaming-initial">
            <div className="ui-genui-placeholder" role="status">
              <span>{L('正在流式构建生成式视图…', 'Streaming generative view…')}</span>
            </div>
          </div>
        ) : (
          <GenUIErrorBoundary fallback={sourceFallback}>
            <div className={`ui-genui-body ${isPhone ? 'ui-genui-body--compact' : ''}`}>
              <GenUINodeView node={ir.root} ctx={renderCtx} />
              {ir.truncated && (
                <div className="mt-3 flex items-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50/70 px-2.5 py-1.5 text-[11.5px] text-amber-800 dark:text-amber-300">
                  <AlertTriangle size={12} className="shrink-0" />
                  <span>
                    {L(
                      '内容已按安全上限截断，完整结果请切换「源码」查看。',
                      'View truncated at safety limit; toggle Source to inspect full output.'
                    )}
                  </span>
                </div>
              )}
            </div>
          </GenUIErrorBoundary>
        )}
      </div>

      {desktopModalOpen && !isPhone && (
        <div
          className="fixed inset-0 z-[60] grid place-items-center bg-scrim/35 p-6"
          onMouseDown={e => {
            if (e.currentTarget === e.target) setDesktopModalOpen(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={L('生成式视图全屏预览', 'Generative view fullscreen')}
            data-testid="genui-desktop-modal"
            className="flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-[rgb(var(--surface))] shadow-[0_24px_80px_rgba(24,24,27,.22)]"
          >
            <div className="flex items-center justify-between border-b border-zinc-200 px-4 py-3">
              <div className="ui-genui-brand">
                <Sparkles size={13} className="text-amber-600 dark:text-amber-400" />
                <span className="text-[13px] font-semibold text-zinc-900">
                  {L('生成式视图', 'Generative View')}
                </span>
                <span className="ui-genui-protocol-tag">{protocolBadgeLabel(ir.protocol)}</span>
              </div>
              <button
                type="button"
                onClick={() => setDesktopModalOpen(false)}
                aria-label={L('关闭', 'Close')}
                className="grid h-8 w-8 place-items-center rounded-lg text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"
              >
                <X size={16} />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-5">
              <GenUIBlock
                code={code}
                format={format}
                sessionId={sessionId}
                isStreaming={isStreaming}
                themeMode={themeMode}
                followUpDisabled={followUpDisabled}
                followUpDisabledReason={followUpDisabledReason}
                onFollowUp={msg => {
                  setDesktopModalOpen(false);
                  onFollowUp?.(msg);
                }}
                fullscreen
                surfaceKeyOverride={surfaceKey}
              />
            </div>
          </div>
        </div>
      )}
    </>
  );
});

export default GenUIBlock;
