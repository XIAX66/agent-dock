import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Check, Copy, Download, RefreshCw, Terminal } from 'lucide-react';
import { api, type SelfUpdateStatus } from './api';
import {
  downloadPercent,
  formatSpeed,
  formatTransferred,
  type DesktopUpdateState
} from './desktop-update';
import { ExitGate } from './ExitGate';
import { useBi } from './i18n';
import { Spinner } from './Loaders';
import {
  SELF_UPDATE_QUERY_KEY,
  setSelfUpdateStarting,
  setSelfUpdateWatch,
  shortVersion,
  useSelfUpdateClientState
} from './self-update-progress';
import { useModalFocusTrap } from './useModalFocusTrap';

export type QuickUpdateConfirmDialogProps = {
  open: boolean;
  onClose(): void;
  serverStatus?: SelfUpdateStatus;
  desktop?: {
    state?: DesktopUpdateState;
    installing: boolean;
    download(): Promise<DesktopUpdateState | undefined>;
    install(): Promise<DesktopUpdateState | undefined>;
  };
};

export function buildManualUpdateCommand(status?: SelfUpdateStatus): string {
  const tag = status?.distTag?.trim() || 'latest';
  if (status?.runtime === 'foreground') {
    return `npm install -g @agent-dock/cli@${tag}`;
  }
  return `npm install -g @agent-dock/cli@${tag} && agent-dock restart`;
}

/**
 * 侧栏左下角新版本标签点击后直接唤起的二次确认更新弹窗：
 * - 复用真实更新链路（服务端 `api.startSelfUpdate` / 桌面端 `download`/`install`）；
 * - 清晰展示 当前版本 → 目标版本、简洁人话影响说明与即时状态反馈；
 * - 使用 ExitGate + ui-overlay/ui-dialog 保证入退场空间连续性；
 * - 通过 Portal 挂到 document.body，避免被侧栏 transform 包含块裁切。
 */
export function QuickUpdateConfirmDialog(props: QuickUpdateConfirmDialogProps) {
  if (typeof document === 'undefined' || !document.body) return null;
  return createPortal(
    <ExitGate open={props.open}>
      <QuickUpdateConfirmPanel {...props}/>
    </ExitGate>,
    document.body
  );
}

function QuickUpdateConfirmPanel({
  onClose,
  serverStatus,
  desktop
}: QuickUpdateConfirmDialogProps) {
  const L = useBi();
  const qc = useQueryClient();
  const selfUpdateClient = useSelfUpdateClientState();
  const panelRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  const [desktopBusy, setDesktopBusy] = useState(false);
  const [desktopError, setDesktopError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const startServerUpdate = useMutation({
    mutationFn: api.startSelfUpdate,
    onMutate: () => { setSelfUpdateStarting(true); },
    onSuccess: (next: SelfUpdateStatus) => {
      qc.setQueryData(SELF_UPDATE_QUERY_KEY, next);
      setSelfUpdateWatch({
        fromVersion: next.currentVersion,
        ...(next.latestVersion ? { targetVersion: next.latestVersion } : {}),
        startedAt: Date.now()
      });
      setSelfUpdateStarting(false);
      onClose();
    },
    onError: () => { setSelfUpdateStarting(false); }
  });

  const isDesktop = Boolean(desktop);
  const desktopState = desktop?.state;
  const desktopPhase = desktopState?.phase;

  const currentRaw = isDesktop
    ? desktopState?.currentVersion
    : (selfUpdateClient.watch?.fromVersion ?? serverStatus?.currentVersion);
  const targetRaw = isDesktop
    ? desktopState?.latestVersion
    : (selfUpdateClient.watch?.targetVersion ?? serverStatus?.latestVersion);
  const currentShort = currentRaw ? shortVersion(currentRaw) : undefined;
  const targetShort = targetRaw ? shortVersion(targetRaw) : undefined;
  const distTag = !isDesktop ? serverStatus?.distTag : undefined;

  const isServerUpdating = !isDesktop && (
    selfUpdateClient.starting
    || Boolean(selfUpdateClient.watch)
    || Boolean(serverStatus?.updating)
  );
  const isDesktopDownloading = isDesktop && desktopPhase === 'downloading';
  const isDesktopInstalling = isDesktop && (desktopPhase === 'installing' || Boolean(desktop?.installing));
  const isDesktopDownloaded = isDesktop && desktopPhase === 'downloaded';
  const isUpdatingNow = isServerUpdating || isDesktopDownloading || isDesktopInstalling;
  const isSubmitting = startServerUpdate.isPending || desktopBusy;
  const isManualOnly = !isDesktop && !isUpdatingNow && serverStatus !== undefined && !serverStatus.canUpdate;
  const manualCommand = buildManualUpdateCommand(serverStatus);

  useModalFocusTrap({
    panel: panelRef,
    initial: cancelRef,
    dismissible: !isSubmitting,
    onDismiss: onClose
  });

  useEffect(() => {
    setDesktopError(null);
  }, [desktopPhase]);

  const handleCopyManualCommand = async () => {
    try {
      await navigator.clipboard.writeText(manualCommand);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1_800);
    } catch {
      /* ignore clipboard denial */
    }
  };

  const handleConfirm = async () => {
    if (isSubmitting || isUpdatingNow) return;
    if (isDesktop && desktop) {
      setDesktopBusy(true);
      setDesktopError(null);
      try {
        if (isDesktopDownloaded) {
          await desktop.install();
        } else {
          const next = await desktop.download();
          if (next?.phase === 'error') {
            setDesktopError(next.error ?? L('下载更新失败，请稍后重试。', 'Failed to download update. Please retry.'));
            return;
          }
          onClose();
        }
      } catch (err) {
        setDesktopError(err instanceof Error ? err.message : String(err));
      } finally {
        setDesktopBusy(false);
      }
      return;
    }
    startServerUpdate.reset();
    startServerUpdate.mutate();
  };

  const errorMessage = desktopError ?? startServerUpdate.error?.message;
  const percent = desktopState ? Math.round(downloadPercent(desktopState)) : 0;
  const transferred = desktopState ? formatTransferred(desktopState) : '';
  const speed = desktopState ? formatSpeed(desktopState.bytesPerSecond) : '';

  const title = isUpdatingNow
    ? L('正在更新 AgentDock', 'Updating AgentDock')
    : isManualOnly
      ? L('需要手动更新', 'Manual Update Required')
      : isDesktopDownloaded
        ? L(
            `重启并安装 ${targetShort ? `v${targetShort}` : '新版本'}？`,
            `Restart and install ${targetShort ? `v${targetShort}` : 'update'}?`
          )
        : L(
            `更新到 ${targetShort ? `v${targetShort}` : '新版本'}？`,
            `Update to ${targetShort ? `v${targetShort}` : 'new version'}?`
          );

  const description = isUpdatingNow
    ? isDesktopDownloading
      ? L(
          `正在下载安装包（${percent}%）${speed ? ` · ${speed}` : ''}，下载完成后可一键重启安装。`,
          `Downloading update (${percent}%)${speed ? ` · ${speed}` : ''}. You can restart to install once ready.`
        )
      : L(
          '正在安装新版本并重启服务，完成后页面会自动刷新。',
          'Installing the new version and restarting. This page will reload automatically when ready.'
        )
    : isManualOnly
      ? serverStatus?.runtime === 'foreground'
        ? L(
            '当前在前台终端运行，无法自动重启。请在终端按 Ctrl-C 停止后执行下方命令，再重新启动。',
            'AgentDock is running in the foreground and cannot restart automatically. Stop it with Ctrl-C, run the command below, then start again.'
          )
        : L(
            '请在运行服务的主机终端执行下方命令完成更新。',
            'Run the command below on the host machine to update.'
          )
      : isDesktop
        ? isDesktopDownloaded
          ? L(
              '安装包已准备就绪。确认后将退出应用、完成安装并自动重新打开，进行中的任务会被中断。',
              'The update is downloaded. AgentDock will quit, install, and relaunch. Active tasks will be interrupted.'
            )
          : L(
              '将在后台下载安装包，下载完成后提示重启安装，不中断当前对话。',
              'Downloads the update in the background and prompts to restart once ready.'
            )
        : L(
            '将自动安装新版本并重启服务。正在运行的任务会被中断，完成后页面自动刷新。',
            'Installs the new version and restarts the service. Active tasks will be interrupted and this page will auto-reload.'
          );

  const confirmLabel = isSubmitting
    ? L('正在启动…', 'Starting…')
    : isDesktop
      ? isDesktopDownloaded
        ? L('重启并安装', 'Restart & Install')
        : L('下载更新', 'Download Update')
      : L('确认更新', 'Update Now');

  return (
    <div
      data-testid="quick-update-confirm-overlay"
      className="ui-overlay fixed inset-0 z-[75] grid place-items-center bg-scrim/35 p-4"
      onMouseDown={event => {
        if (!isSubmitting && event.currentTarget === event.target) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="quick-update-dialog-title"
        aria-describedby="quick-update-dialog-desc"
        data-testid="quick-update-confirm-dialog"
        className="ui-dialog w-full max-w-[420px] overflow-hidden rounded-[16px] border border-zinc-200 bg-white text-zinc-900 shadow-[0_28px_90px_rgba(24,24,27,.24)]"
      >
        <div className="space-y-3.5 px-5 pb-4 pt-5">
          <div className="flex items-start gap-3">
            <span
              className={`grid h-10 w-10 shrink-0 place-items-center rounded-xl ${
                isManualOnly
                  ? 'bg-zinc-100 text-zinc-700'
                  : 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200/70'
              }`}
              aria-hidden="true"
            >
              {isUpdatingNow ? (
                <Spinner size={17} className="text-emerald-600"/>
              ) : isManualOnly ? (
                <Terminal size={18}/>
              ) : isDesktop && !isDesktopDownloaded ? (
                <Download size={18}/>
              ) : (
                <RefreshCw size={18}/>
              )}
            </span>
            <div className="min-w-0 flex-1 pt-0.5">
              <h2
                id="quick-update-dialog-title"
                className="text-[15.5px] font-semibold leading-snug tracking-[-.01em] text-zinc-900"
              >
                {title}
              </h2>
              <p
                id="quick-update-dialog-desc"
                className="mt-1 text-[12.5px] leading-5 text-zinc-500"
              >
                {description}
              </p>
            </div>
          </div>

          {(currentShort || targetShort) && (
            <div
              data-testid="quick-update-version-diff"
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-200/80 bg-zinc-50/75 px-3.5 py-2.5 text-[12.5px]"
            >
              <div className="flex min-w-0 items-center gap-2 font-mono tabular-nums">
                {currentShort && (
                  <span data-testid="quick-update-from-version" className="text-zinc-500">
                    v{currentShort}
                  </span>
                )}
                {currentShort && targetShort && (
                  <ArrowRight size={13} className="shrink-0 text-zinc-400" aria-hidden="true"/>
                )}
                {targetShort && (
                  <span
                    data-testid="quick-update-to-version"
                    className="rounded-md bg-emerald-50 px-1.5 py-0.5 font-semibold text-emerald-700 ring-1 ring-emerald-200/70"
                  >
                    v{targetShort}
                  </span>
                )}
              </div>
              {distTag && distTag !== 'latest' && (
                <span className="rounded-full border border-zinc-200 bg-white px-2 py-0.5 text-[11px] font-medium text-zinc-600">
                  {distTag}
                </span>
              )}
            </div>
          )}

          {isDesktopDownloading && (
            <div className="space-y-1.5">
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-100">
                <div
                  className="h-full rounded-full bg-emerald-500 transition-transform duration-300 origin-left"
                  style={{ transform: `scaleX(${Math.max(0.02, percent / 100)})` }}
                />
              </div>
              {transferred && (
                <div className="flex items-center justify-between text-[11px] tabular-nums text-zinc-400">
                  <span>{transferred}</span>
                  <span>{percent}%</span>
                </div>
              )}
            </div>
          )}

          {isManualOnly && (
            <div className="space-y-2 rounded-xl border border-zinc-200/80 bg-zinc-50/80 p-3">
              <pre
                data-testid="quick-update-manual-command"
                className="overflow-x-auto whitespace-pre-wrap break-all font-mono text-[11.5px] leading-5 text-zinc-800"
              >
                {manualCommand}
              </pre>
              <div className="flex justify-end">
                <button
                  type="button"
                  data-testid="quick-update-copy-manual"
                  onClick={() => void handleCopyManualCommand()}
                  className="ui-press inline-flex h-7 items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 text-[11.5px] font-medium text-zinc-700 hover:bg-zinc-50 hover:text-zinc-900"
                >
                  {copied ? <Check size={12} className="text-emerald-600"/> : <Copy size={12}/>}
                  <span>{copied ? L('已复制', 'Copied') : L('复制命令', 'Copy Command')}</span>
                </button>
              </div>
            </div>
          )}

          {errorMessage && (
            <div
              role="alert"
              data-testid="quick-update-error"
              className="rounded-xl border border-red-200/80 bg-red-50 px-3 py-2 text-[12px] leading-5 text-red-700"
            >
              {errorMessage}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-zinc-100 bg-zinc-50/70 px-4 py-3 sm:px-5">
          {isUpdatingNow || isManualOnly ? (
            <button
              ref={cancelRef}
              type="button"
              data-testid="quick-update-close-btn"
              onClick={onClose}
              className="ui-press inline-flex min-h-[40px] items-center justify-center rounded-xl bg-accent px-4 text-[13px] font-medium text-accent-fg transition-opacity hover:opacity-90 sm:min-h-[34px] sm:rounded-lg sm:text-[12.5px]"
            >
              {L('知道了', 'Got it')}
            </button>
          ) : (
            <>
              <button
                ref={cancelRef}
                type="button"
                data-testid="quick-update-cancel-btn"
                disabled={isSubmitting}
                onClick={onClose}
                className="ui-press inline-flex min-h-[40px] flex-1 items-center justify-center rounded-xl border border-zinc-200 bg-white px-3.5 text-[13px] font-medium text-zinc-700 transition-colors hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-50 sm:min-h-[34px] sm:flex-none sm:rounded-lg sm:text-[12.5px]"
              >
                {L('暂不更新', 'Later')}
              </button>
              <button
                type="button"
                data-testid="quick-update-confirm-btn"
                disabled={isSubmitting}
                onClick={() => void handleConfirm()}
                className="ui-press inline-flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-xl bg-accent px-4 text-[13px] font-medium text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-55 sm:min-h-[34px] sm:flex-none sm:rounded-lg sm:text-[12.5px]"
              >
                {isSubmitting && <Spinner size={13} className="text-current"/>}
                <span>{confirmLabel}</span>
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
