import { formatLarkListeningDisabledCopy, type Locale } from '@agent-dock/agent-dock-shared';
import type { LarkAvatarStatus } from './api';
import { bi } from './i18n';

export type LarkAvatarDisplayKind =
  | 'running'
  | 'reconnecting'
  | 'unconnected'
  | 'paused'
  | 'disabled'
  | 'expired'
  | 'disconnected';

export type LarkAvatarTone = 'ok' | 'info' | 'warn' | 'neutral';

export interface LarkAvatarConnectionPresentation {
  kind: LarkAvatarDisplayKind;
  tone: LarkAvatarTone;
  pulse: boolean;
  pillLabel: string;
  pillClass: string;
  dotClass: string;
  bannerText?: string;
  cardDescription: string;
  liveLinkLabel: string;
  syncStatusLabel: string;
  pipelineStatus: 'ok' | 'warn';
  pipelineHint: string;
  overviewLabel: string;
  overviewClass: string;
  canReconnect: boolean;
  isLiveConnected: boolean;
}

const PILL_STYLES: Record<LarkAvatarTone, { pillClass: string; dotClass: string }> = {
  ok: {
    pillClass: 'bg-emerald-50 text-emerald-700',
    dotClass: 'bg-emerald-500'
  },
  info: {
    pillClass: 'bg-sky-50 text-sky-700',
    dotClass: 'bg-sky-500'
  },
  warn: {
    pillClass: 'bg-amber-50 text-amber-700',
    dotClass: 'bg-amber-500'
  },
  neutral: {
    pillClass: 'bg-zinc-100 text-zinc-500',
    dotClass: 'bg-zinc-400'
  }
};

/**
 * 统一解析 AI 飞书分身的真实长连接活性状态，彻底避免仅凭持久化 state/listening 误报「运行中」。
 */
export function describeLarkAvatarConnection(
  status: Pick<
    LarkAvatarStatus,
    'configured' | 'connected' | 'live' | 'listening' | 'listeningDisabled' | 'listeningDisabledSource' | 'state' | 'connectionState' | 'syncLoopActive' | 'syncIntervalSeconds' | 'lastError'
  > | null | undefined,
  locale: Locale = 'zh-CN'
): LarkAvatarConnectionPresentation {
  const L = (zh: string, en: string) => bi(zh, en, locale);
  const configured = Boolean(status?.configured);
  const listening = status?.listening !== false;
  const listeningDisabled = status?.listeningDisabled === true;
  const hasExplicitLive = typeof status?.live === 'boolean';
  const live = hasExplicitLive ? Boolean(status?.live) : Boolean(status?.connected);
  const connectionState = status?.connectionState;
  const syncInterval = status?.syncIntervalSeconds ?? 30;
  const syncActive = status?.syncLoopActive === true;

  const isExpired = status?.state === 'expired' || connectionState === 'expired';
  const isLiveConnected = Boolean(
    status?.connected
    && live
    && (!connectionState || connectionState === 'connected')
    && listening
    && !isExpired
  );
  const isReconnecting = configured && listening && !isExpired && !isLiveConnected && (
    status?.state === 'connecting'
    || connectionState === 'connecting'
    || connectionState === 'reconnecting'
  );

  if (!configured) {
    const style = PILL_STYLES.neutral;
    return {
      kind: 'disconnected',
      tone: 'neutral',
      pulse: false,
      pillLabel: L('未连接', 'Disconnected'),
      ...style,
      cardDescription: L(
        '尚未登录个人飞书账号，扫码后可常驻接收消息。',
        'Not signed in yet. Scan QR to connect your personal Lark account.'
      ),
      liveLinkLabel: L('未连接', 'Disconnected'),
      syncStatusLabel: L('未启动', 'Inactive'),
      pipelineStatus: 'warn',
      pipelineHint: L('未连接飞书账号', 'Lark account not connected'),
      overviewLabel: L('未连接', 'Disconnected'),
      overviewClass: 'text-zinc-500',
      canReconnect: false,
      isLiveConnected: false
    };
  }

  if (isExpired) {
    const style = PILL_STYLES.warn;
    return {
      kind: 'expired',
      tone: 'warn',
      pulse: false,
      pillLabel: L('会话已失效', 'Session Expired'),
      ...style,
      cardDescription: L(
        '飞书登录会话已失效，长连接与定时补收均已停止，请重新扫码连接。',
        'Your Lark session has expired; WebSocket and catch-up sync are stopped. Re-scan QR to reconnect.'
      ),
      liveLinkLabel: L('会话已失效', 'Session expired'),
      syncStatusLabel: L('已停止（会话失效）', 'Stopped (expired)'),
      pipelineStatus: 'warn',
      pipelineHint: L('飞书登录态已失效，需重新扫码', 'Session expired — re-scan QR'),
      overviewLabel: L('会话已失效', 'Session expired'),
      overviewClass: 'text-amber-700',
      canReconnect: false,
      isLiveConnected: false
    };
  }

  if (!listening) {
    const style = PILL_STYLES.neutral;
    return {
      kind: 'paused',
      tone: 'neutral',
      pulse: false,
      pillLabel: L('已暂停', 'Paused'),
      ...style,
      bannerText: L(
        '监听已暂停，不会接收新消息或触发 Agent；登录凭证仍保留，可随时恢复。',
        'Listener is paused — no new messages or Agent triggers. Credentials are preserved.'
      ),
      cardDescription: L(
        '监听已暂停，WebSocket 和定时补拉均已停止；登录凭证仍保留在本机。',
        'Listener paused; WebSocket and polling stopped while credentials remain stored.'
      ),
      liveLinkLabel: L('已暂停', 'Paused'),
      syncStatusLabel: L('已暂停', 'Paused'),
      pipelineStatus: 'warn',
      pipelineHint: L('分身监听已暂停', 'Avatar listener paused'),
      overviewLabel: L('已暂停', 'Paused'),
      overviewClass: 'text-zinc-500',
      canReconnect: false,
      isLiveConnected: false
    };
  }

  if (isLiveConnected) {
    const style = PILL_STYLES.ok;
    return {
      kind: 'running',
      tone: 'ok',
      pulse: false,
      pillLabel: L('运行中', 'Running'),
      ...style,
      cardDescription: L(
        '本人身份常驻在线，WebSocket 实时接收消息并定时补拉群聊。',
        'Always online as your account via live WebSocket and periodic group sync.'
      ),
      liveLinkLabel: L('WebSocket 在线', 'WebSocket online'),
      syncStatusLabel: syncActive
        ? L(`每 ${syncInterval} 秒补拉（运行中）`, `Every ${syncInterval}s (active)`)
        : L(`每 ${syncInterval} 秒补拉（待启动）`, `Every ${syncInterval}s (pending)`),
      pipelineStatus: 'ok',
      pipelineHint: syncActive
        ? L(`WebSocket + ${syncInterval}s 补拉在线`, `WebSocket + ${syncInterval}s sync active`)
        : L('WebSocket 在线（补拉待启动）', 'WebSocket online (sync pending)'),
      overviewLabel: L('运行中', 'Running'),
      overviewClass: 'text-emerald-700',
      canReconnect: false,
      isLiveConnected: true
    };
  }

  if (listeningDisabled && !live) {
    const style = PILL_STYLES.warn;
    const disabledCopy = formatLarkListeningDisabledCopy(status?.listeningDisabledSource, locale);
    return {
      kind: 'disabled',
      tone: 'warn',
      pulse: false,
      pillLabel: L('已禁听', 'Disabled'),
      ...style,
      bannerText: disabledCopy.avatarBannerText,
      cardDescription: disabledCopy.avatarCardDescription,
      liveLinkLabel: disabledCopy.avatarLiveLinkLabel,
      syncStatusLabel: L('已禁听', 'Disabled'),
      pipelineStatus: 'warn',
      pipelineHint: disabledCopy.avatarPipelineHint,
      overviewLabel: L('已禁听', 'Disabled'),
      overviewClass: 'text-amber-700',
      canReconnect: false,
      isLiveConnected: false
    };
  }

  if (isReconnecting) {
    const style = PILL_STYLES.info;
    const errorSuffix = status?.lastError ? L(`：${status.lastError}`, `: ${status.lastError}`) : '…';
    return {
      kind: 'reconnecting',
      tone: 'info',
      pulse: true,
      pillLabel: L('正在重连', 'Reconnecting'),
      ...style,
      bannerText: `${L('WebSocket 长连接正在建立/重连', 'Reconnecting WebSocket')}${errorSuffix}`,
      cardDescription: L(
        '正在建立或恢复 WebSocket 长连接，连接就绪后将自动补收积压消息。',
        'Connecting or reconnecting WebSocket; missed messages will catch up automatically once online.'
      ),
      liveLinkLabel: L('正在重连', 'Reconnecting'),
      syncStatusLabel: syncActive
        ? L(`每 ${syncInterval} 秒补拉（等待重连）`, `Every ${syncInterval}s (awaiting reconnect)`)
        : L('补拉待连接就绪', 'Sync waiting for connection'),
      pipelineStatus: 'warn',
      pipelineHint: L('WebSocket 正在重连 · 点击查看', 'Reconnecting WebSocket · View status'),
      overviewLabel: L('正在重连', 'Reconnecting'),
      overviewClass: 'text-sky-700',
      canReconnect: true,
      isLiveConnected: false
    };
  }

  if (configured) {
    const style = PILL_STYLES.warn;
    return {
      kind: 'unconnected',
      tone: 'warn',
      pulse: false,
      pillLabel: L('未建立连接', 'Not Connected'),
      ...style,
      bannerText: status?.lastError
        ? L(
            `长连接尚未建立（${status.lastError}），后台将自动尝试自愈拉起，也可立即手动重连。`,
            `WebSocket is not active (${status.lastError}). Background recovery will retry automatically, or click Reconnect now.`
          )
        : L(
            '账号已登录且监听已开启，但当前内存中没有活跃的 WebSocket 长连接与定时补收。后台将自动尝试拉起，也可立即手动重连。',
            'Account is signed in and listening is enabled, but no live WebSocket or catch-up timer is active. Background recovery will retry automatically, or click Reconnect now.'
          ),
      cardDescription: L(
        '当前未检测到活跃的 WebSocket 长连接与补收定时器，后台自愈正在等待拉起，也可手动触发重连。',
        'No active WebSocket or catch-up timer detected in memory. Background self-healing will recover it, or reconnect manually.'
      ),
      liveLinkLabel: L('长连接未建立', 'WebSocket not active'),
      syncStatusLabel: L('定时补拉未启动', 'Sync loop inactive'),
      pipelineStatus: 'warn',
      pipelineHint: L('长连接未建立 · 点击立即重连', 'WebSocket not active · Click to reconnect'),
      overviewLabel: L('未建立连接', 'Not connected'),
      overviewClass: 'text-amber-700',
      canReconnect: true,
      isLiveConnected: false
    };
  }

  const style = PILL_STYLES.neutral;
  return {
    kind: 'disconnected',
    tone: 'neutral',
    pulse: false,
    pillLabel: L('未连接', 'Disconnected'),
    ...style,
    cardDescription: L(
      '尚未登录个人飞书账号，扫码后可常驻接收消息。',
      'Not signed in yet. Scan QR to connect your personal Lark account.'
    ),
    liveLinkLabel: L('未连接', 'Disconnected'),
    syncStatusLabel: L('未启动', 'Inactive'),
    pipelineStatus: 'warn',
    pipelineHint: L('未连接飞书账号', 'Lark account not connected'),
    overviewLabel: L('未连接', 'Disconnected'),
    overviewClass: 'text-zinc-500',
    canReconnect: false,
    isLiveConnected: false
  };
}
