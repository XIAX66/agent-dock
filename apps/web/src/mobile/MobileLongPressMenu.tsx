import { memo, useEffect } from 'react';
import { Copy, FileCode2, GitFork, ImageDown, ScrollText, TextQuote } from 'lucide-react';
import { useBi } from '../i18n';

export interface MobileLongPressPayload {
  role: 'assistant' | 'user';
  previewText: string;
  blockText: string;
  blockLabel?: string;
  rawMarkdown: string;
  plainText: string;
  turnId?: string;
  sectionId?: string;
  canQuote: boolean;
  alreadyQuoted?: boolean;
  onQuote(): void;
  onCopyPlain(): void;
  onCopyMarkdown(): void;
  onStartSideChat?(): void;
  onExportImage?(): void;
  onViewRawLog?(): void;
}

/**
 * Native-style floating preview + context action menu triggered by 460ms long-press on a message block (`z-[80]`).
 * Matches Opus's `03-longpress-menu-light.png`: crisp floating preview card + 2-group action list on a 26% scrim (no blur).
 */
export const MobileLongPressMenu = memo(function MobileLongPressMenu({
  payload,
  onClose
}: {
  payload: MobileLongPressPayload | null;
  onClose(): void;
}) {
  const L = useBi();

  useEffect(() => {
    if (!payload) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose, payload]);

  if (!payload) return null;

  const primaryActions = [
    ...(payload.canQuote
      ? [{
          id: 'quote',
          testId: 'mobile-lp-quote',
          label: payload.alreadyQuoted
            ? L('编辑此段批注', 'Edit annotation')
            : payload.role === 'user'
              ? L('重新填入输入框', 'Refill into input')
              : L('原地批注此段', 'Annotate this block'),
          icon: <TextQuote size={18} className="text-zinc-500"/>,
          onSelect: () => { onClose(); payload.onQuote(); }
        }]
      : []),
    {
      id: 'copy-plain',
      testId: 'mobile-lp-copy',
      label: L('复制', 'Copy'),
      icon: <Copy size={18} className="text-zinc-500"/>,
      onSelect: () => { onClose(); payload.onCopyPlain(); }
    },
    {
      id: 'copy-md',
      testId: 'mobile-lp-copy-md',
      label: L('复制为 Markdown', 'Copy as Markdown'),
      icon: <FileCode2 size={18} className="text-zinc-500"/>,
      onSelect: () => { onClose(); payload.onCopyMarkdown(); }
    }
  ];

  const secondaryActions = [
    ...(payload.onStartSideChat
      ? [{
          id: 'side-chat',
          testId: 'mobile-lp-side-chat',
          label: L('从这里开侧边会话', 'Start side session'),
          icon: <GitFork size={18} className="text-zinc-500"/>,
          onSelect: () => { onClose(); payload.onStartSideChat?.(); }
        }]
      : []),
    ...(payload.onExportImage
      ? [{
          id: 'export-image',
          testId: 'mobile-lp-export-image',
          label: L('导出为图片', 'Export as image'),
          icon: <ImageDown size={18} className="text-zinc-500"/>,
          onSelect: () => { onClose(); payload.onExportImage?.(); }
        }]
      : []),
    ...(payload.onViewRawLog
      ? [{
          id: 'raw-log',
          testId: 'mobile-lp-raw-log',
          label: L('查看原始日志', 'View raw logs'),
          icon: <ScrollText size={18} className="text-zinc-500"/>,
          onSelect: () => { onClose(); payload.onViewRawLog?.(); }
        }]
      : [])
  ];

  return (
    <div
      data-testid="mobile-longpress-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={L('消息操作菜单', 'Message actions')}
      className="absolute inset-0 z-[80] flex flex-col justify-center px-4 py-8"
    >
      <div
        data-testid="mobile-longpress-scrim"
        onClick={onClose}
        className="absolute inset-0 bg-scrim/30 dark:bg-scrim/55"
      />
      <div className="ui-phone-lp-pop relative z-10 mx-auto flex w-full max-w-[360px] flex-col gap-2.5">
        <div
          data-testid="mobile-longpress-preview"
          className="max-h-[200px] overflow-hidden rounded-2xl border border-zinc-200/90 bg-canvas px-3.5 py-3 text-[15px] leading-[1.55] text-zinc-900 shadow-[0_12px_36px_rgba(0,0,0,0.18)]"
        >
          <p className="m-0 line-clamp-6 whitespace-pre-wrap break-words">{payload.previewText}</p>
        </div>
        <div
          data-testid="mobile-longpress-menu"
          className="w-[256px] overflow-hidden rounded-2xl border border-zinc-200/80 bg-[rgb(var(--elevated))] shadow-[0_12px_36px_rgba(0,0,0,0.22)]"
        >
          {primaryActions.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              data-testid={item.testId}
              onClick={item.onSelect}
              className={`flex h-[46px] w-full items-center justify-between px-4 text-left text-[15.5px] text-zinc-900 active:bg-zinc-100 ${
                idx > 0 ? 'border-t border-zinc-200/70' : ''
              }`}
            >
              <span>{item.label}</span>
              {item.icon}
            </button>
          ))}
          {secondaryActions.length > 0 && (
            <>
              <div aria-hidden="true" className="h-[7px] bg-zinc-200/60"/>
              {secondaryActions.map((item, idx) => (
                <button
                  key={item.id}
                  type="button"
                  data-testid={item.testId}
                  onClick={item.onSelect}
                  className={`flex h-[46px] w-full items-center justify-between px-4 text-left text-[15.5px] text-zinc-900 active:bg-zinc-100 ${
                    idx > 0 ? 'border-t border-zinc-200/70' : ''
                  }`}
                >
                  <span>{item.label}</span>
                  {item.icon}
                </button>
              ))}
            </>
          )}
        </div>
      </div>
    </div>
  );
});
