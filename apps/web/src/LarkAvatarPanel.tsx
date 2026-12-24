import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button, Switch } from 'antd';
import { QRCodeSVG } from 'qrcode.react';
import {
  AlertTriangle, ArrowLeft, Check, CheckCircle2, ChevronRight, CircleAlert, Database, Hash, LoaderCircle, MessageCircle,
  Pause, Play, Plus, RefreshCw, Search, Send, Settings2, Sparkles, Terminal, Trash2, Users, Wifi, X
} from 'lucide-react';
import {
  DEFAULT_LARK_ACK_REACTION_EMOJI,
  normalizeLarkReactionEmoji,
  type Locale
} from '@agent-dock/agent-dock-shared';
import { AiTextAssistControl, AiUndoCapsule, useAiFlash } from './AiTextAssist';
import { SlidingSegmented } from './ui-controls';
import { useToast } from './Toast';
import { useCompanion } from './companion/useCompanion';
import {
  MAX_WAKE_COMMANDS,
  MAX_WAKE_LABEL_LENGTH,
  MAX_WAKE_PREFIX_LENGTH,
  QUICK_WAKE_PREFIX_PRESETS,
  cloneLarkAvatarWakeCommand,
  createWakeCommandRule,
  describeLarkAvatarReplyForwardMode,
  formatWakeCommandTabLabel,
  normalizeLarkAvatarReactionBotAppIds,
  normalizeLarkAvatarReplyForwardMode,
  normalizeWakeCommandForEditor,
  prepareWakeCommandsForSave,
  validateWakeCommandPrefixToken,
  validateWakeCommandsList
} from './lark-avatar-config-form';
import { LarkAvatarWakeCommandEditor } from './LarkAvatarWakeCommandEditor';
import {
  DEFAULT_INBOX_CLEANUP_WARN_THRESHOLD,
  DEFAULT_INBOX_MAX_ITEMS,
  MAX_CONFIGURABLE_INBOX_ITEMS,
  evaluateCleanupReminder,
  formatCleanupSuccessMessage,
  formatRetentionSummary,
  parseRetentionInput,
  resolveQuickKeepLatest
} from './lark-avatar-retention';
import { resolveReactionTriggerEmojis } from './lark-avatar-emoji';
import { ReactionEmojiPicker } from './ReactionEmojiPicker';
import { describeLarkAvatarConnection } from './lark-avatar-status';
import {
  api,
  type LarkAvatarConfigRecord,
  type LarkAvatarChatSummary,
  type LarkAvatarDraft,
  type LarkAvatarInboxItem,
  type LarkAvatarLoginSnapshot,
  type LarkAvatarRegion,
  type LarkAvatarStatus,
  type LarkAvatarWakeCommand,
  type LarkAvatarWakeCommandKind
} from './api';
import { bi, useBi, useLocale } from './i18n';
import { useSettingsDeepLink, useSettingsDirtyGuard } from './settings/settings-context';
import { focusInvalidField } from './settings/form-validation';
import {
  InlineFieldError,
  RequiredMark,
  SettingsCard,
  SettingsDirtyBar,
  SettingsDisclosureSection,
  SettingsEmptyOrErrorCard,
  SettingsPipelineStrip,
  SettingsSectionHeader,
  SettingsStatusPill
} from './settings/SettingsPrimitives';

type Tab = 'overview' | 'chats' | 'settings';
type Conversation = {
  key: string;
  threadKey: string;
  chatId: string;
  title: string;
  chatType: string;
  avatarUrl?: string;
  avatarFallbackUrl?: string;
  items: LarkAvatarInboxItem[];
  drafts: LarkAvatarDraft[];
  latestAt: string;
  latestText: string;
};
type ChatOption = LarkAvatarChatSummary & { avatarFallbackUrl?: string };

const normalizeAvatarAckEmojiForm = (value: string | undefined): string =>
  (value ? normalizeLarkReactionEmoji(value) : undefined) || DEFAULT_LARK_ACK_REACTION_EMOJI;

const LEGACY_REACTION_ANCHORS = new Set([
  'reaction-trigger-enabled',
  'reaction-trigger-bots',
  'reaction-trigger-emoji',
  'reaction-reply-enabled',
  'reaction-trigger-advanced',
  'reaction-session-scope',
  'reaction-multi-bot-direction'
]);

const input = 'mt-1.5 h-11 w-full rounded-xl border border-zinc-300 bg-white px-3 text-[16px] text-zinc-900 outline-none transition-colors placeholder:text-zinc-400 focus:border-zinc-500 sm:h-9 sm:rounded-lg sm:text-[12px]';
const field = 'text-[12px] font-medium text-zinc-700';
const section = 'rounded-xl border border-zinc-200 bg-white';
const splitList = (value: string) => value.split(/[\s,，]+/).map(item => item.trim()).filter(Boolean);
const errorText = (error: unknown) => error instanceof Error ? error.message : error ? String(error) : '';
const initial = (name?: string) => (name?.trim()?.[0] ?? '?').toUpperCase();
const timeLabel = (value: string) => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  return date.toDateString() === now.toDateString()
    ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString([], { month: '2-digit', day: '2-digit' });
};
const fullTime = (value: string) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString([], { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
};
const chatTypeText = (type: LarkAvatarChatSummary['type'], locale: Locale) =>
  type === 'group' ? bi("群聊", "Group", locale) : type === 'topic' ? bi("话题群", "Topic Group", locale) : type === 'p2p' ? bi("私聊", "DM", locale) : bi("飞书会话", "Lark Chat", locale);

function Avatar({ name, src, fallbackSrc, size = 32 }: { name?: string; src?: string; fallbackSrc?: string; size?: number }) {
  const sources = [src, fallbackSrc].filter((value, index, all): value is string => Boolean(value) && all.indexOf(value) === index);
  const [sourceIndex, setSourceIndex] = useState(0);
  useEffect(() => setSourceIndex(0), [src, fallbackSrc]);
  const source = sources[sourceIndex];
  if (source) {
    return <img src={source} alt={name ?? ''} loading="lazy" referrerPolicy="no-referrer" onError={() => setSourceIndex(index => index + 1)} className="shrink-0 rounded-full object-cover" style={{ width: size, height: size }} />;
  }
  return <span className="grid shrink-0 place-items-center rounded-full bg-zinc-900 font-semibold text-white" style={{ width: size, height: size, fontSize: Math.max(11, Math.round(size * 0.36)) }}>{initial(name)}</span>;
}

function Segmented<T extends string>({ value, onChange, options, className = '', ariaLabel }: {
  value: T;
  onChange(value: T): void;
  options: Array<{ value: T; label: string }>;
  className?: string;
  ariaLabel?: string;
}) {
  return (
    <SlidingSegmented
      value={value}
      onChange={onChange}
      options={options}
      ariaLabel={ariaLabel}
      size="md"
      className={`h-9 w-full ${className}`}
      itemClassName="px-2.5"
    />
  );
}

function StatusPill({ status }: { status?: LarkAvatarStatus }) {
  const locale = useLocale();
  const meta = describeLarkAvatarConnection(status, locale);
  return (
    <span
      data-testid="lark-avatar-status-pill"
      data-connection-kind={meta.kind}
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium ${meta.pillClass}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${meta.dotClass}${meta.pulse ? ' animate-pulse' : ''}`}/>
      {meta.pillLabel}
    </span>
  );
}

function Stat({ label, value, hint }: { label: string; value: number | string; hint?: string }) {
  return <div className="rounded-xl border border-zinc-200 bg-white px-3.5 py-3 sm:px-4"><p className="text-[11px] text-zinc-500">{label}</p><p className="mt-1 text-[22px] font-semibold leading-none text-zinc-900 sm:text-[24px]">{value}</p>{hint && <p className="mt-1 truncate text-[11px] text-zinc-400">{hint}</p>}</div>;
}

function ConnectView({
  config,
  status,
  open,
  setOpen,
  canGoBack = false,
  inSettingsCenter = false,
  region,
  login,
  starting,
  error,
  cookie,
  setCookie,
  importing,
  onOpen,
  onStart,
  onRegion,
  onCancel,
  onCookieImport,
  onOpenReactionTrigger
}: {
  config?: LarkAvatarConfigRecord | null;
  status?: LarkAvatarStatus;
  open: boolean;
  setOpen(value: boolean): void;
  canGoBack?: boolean;
  inSettingsCenter?: boolean;
  region: LarkAvatarRegion;
  login?: LarkAvatarLoginSnapshot;
  starting: boolean;
  error?: unknown;
  cookie: string;
  setCookie(value: string): void;
  importing: boolean;
  onOpen(): void;
  onStart(): void;
  onRegion(value: LarkAvatarRegion): void;
  onCancel(): void;
  onCookieImport(): void;
  onOpenReactionTrigger?(): void;
}) {
  const L = useBi();
  const [advanced, setAdvanced] = useState(false);
  const localizeLoginMessage = (raw?: string) => {
    if (!raw) return raw;
    if (/^请用.*App 扫码$/.test(raw)) return L(raw, `Scan with ${region === 'feishu' ? 'Feishu' : 'Lark'} app`);
    if (raw === '已扫码，请在手机上确认登录') return L(raw, 'Scanned — please confirm sign-in on your phone');
    if (raw === '扫码已取消或登录出错，请重新生成二维码') return L(raw, 'Sign-in cancelled or failed — please regenerate the QR code');
    if (raw === '尚未开始扫码登录') return L(raw, 'QR sign-in has not started yet');
    return raw;
  };
  const message = errorText(error) || localizeLoginMessage(login?.message);
  const waiting = login?.state === 'waiting' || login?.state === 'scanned';
  const success = login?.state === 'success';
  const failed = login?.state === 'failed';

  if (!open) {
    return (
      <div className="flex h-full items-start justify-center overflow-y-auto overscroll-contain px-4 py-8 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:items-center sm:px-6">
        <div className="w-full max-w-md rounded-xl border border-zinc-200/80 bg-white px-6 py-8 text-center">
          <div className="mx-auto grid h-11 w-11 place-items-center rounded-xl bg-zinc-100 text-zinc-600"><Wifi size={20}/></div>
          <h2 className="mt-3.5 text-[15px] font-semibold text-zinc-900">{L("连接你的飞书账号", "Connect Your Lark Account")}</h2>
          <p className="mt-1.5 text-[12.5px] leading-5 text-zinc-500">{L("扫码登录飞书网页端，以本人身份常驻接收消息并在触发后自动回复，无需创建机器人。", "Scan to sign in to Lark Web as yourself. Receives messages over WebSocket with no bot setup needed.")}</p>
          {status?.lastError && <p className="mt-3 rounded-lg border border-red-200/80 bg-red-50/70 px-3 py-2 text-left text-[12px] text-red-700">{status.lastError}</p>}
          {config?.account && <p className="mt-3 text-[11.5px] text-zinc-400">{L("上次连接", "Last connected")}：{config.account.name}</p>}
          <Button type="primary" size="middle" className="mt-5 !h-10 !w-full !rounded-lg !bg-zinc-900 !px-5 !text-[13px] sm:!h-9 sm:!w-auto" onClick={onOpen}>{config?.account ? L("重新扫码连接", "Reconnect via QR") : L("扫码连接", "Connect via QR")}</Button>
          {inSettingsCenter && onOpenReactionTrigger && (
            <div data-testid="avatar-connect-reaction-moved" className="mt-5 flex flex-wrap items-center justify-center gap-1.5 border-t border-zinc-100 pt-4 text-[11.5px] text-zinc-500">
              <span>{L("找「表情触发任务」？已归位至「飞书机器人」，无需扫码登录分身。", "Looking for Emoji Trigger? Moved to Lark Bots — no QR sign-in needed.")}</span>
              <button
                type="button"
                data-testid="avatar-connect-jump-reaction-btn"
                onClick={onOpenReactionTrigger}
                className="inline-flex items-center gap-0.5 font-medium text-accent hover:underline"
              >
                <span>{L("前往配置", "Open")}</span>
                <ChevronRight size={12}/>
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto overscroll-contain px-4 py-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:px-6">
      <div className="mx-auto max-w-3xl space-y-4">
        {canGoBack && (
          <button type="button" onClick={() => setOpen(false)} className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg px-2 text-[12.5px] font-medium text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 sm:min-h-0 sm:px-0 sm:hover:bg-transparent">
            <ArrowLeft size={14}/>{L("返回分身工作台", "Back to Avatar")}
          </button>
        )}

        {!inSettingsCenter && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-[16px] font-semibold text-zinc-900">{status?.connected ? L("重新连接账号", "Reconnect Account") : L("扫码连接飞书账号", "Scan QR to Connect Lark")}</h2>
              <p className="mt-0.5 text-[12px] text-zinc-500">{L("无需 App ID / App Secret，凭证仅保存在本机 SQLite。", "No App ID/Secret needed; credentials stay in local SQLite.")}</p>
            </div>
            <StatusPill status={status}/>
          </div>
        )}

        <div className="overflow-hidden rounded-xl border border-zinc-200/80 bg-white">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-100 px-4 py-3">
            <div className="flex items-center gap-2">
              <h3 className="text-[13.5px] font-semibold text-zinc-900">{L("手机扫码登录", "Mobile QR Sign-in")}</h3>
              {inSettingsCenter && <StatusPill status={status}/>}
            </div>
            <div className="flex rounded-lg bg-zinc-100 p-0.5">
              {(['feishu', 'lark'] as const).map(value => (
                <button key={value} type="button" onClick={() => onRegion(value)} disabled={starting} className={`min-h-[34px] rounded-md px-2.5 py-1 text-[12px] font-medium transition-colors sm:min-h-0 sm:text-[11.5px] ${region === value ? 'bg-white text-zinc-900 shadow-sm' : 'text-zinc-500 hover:text-zinc-800'}`}>
                  {value === 'feishu' ? L("飞书", "Feishu") : 'Lark'}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-col items-center gap-5 px-5 py-6 sm:flex-row sm:items-center sm:gap-7">
            <div className="grid h-[180px] w-[180px] shrink-0 place-items-center rounded-xl bg-white p-2 ring-1 ring-zinc-200/80">
              {success ? <div className="text-center"><CheckCircle2 size={38} className="mx-auto text-emerald-500"/><p className="mt-2 text-[12px] font-medium text-zinc-800">{L("登录成功", "Signed In")}</p></div>
                : waiting && login?.qrContent ? <QRCodeSVG value={login.qrContent} size={164} marginSize={2} title={L(`${region === 'feishu' ? '飞书' : 'Lark'}登录二维码`, `${region === 'feishu' ? 'Feishu' : 'Lark'} QR Code`)}/>
                : starting || login?.state === 'starting' ? <div className="text-center text-zinc-400"><LoaderCircle size={28} className="mx-auto animate-spin"/><p className="mt-2 text-[11px]">{L("正在获取二维码", "Fetching QR code")}</p></div>
                : <div className="text-center text-zinc-400"><CircleAlert size={28} className="mx-auto"/><p className="mt-2 max-w-[140px] text-[11px] leading-4">{failed ? L("二维码获取失败", "Failed to load QR code") : L("等待生成二维码", "Waiting for QR code")}</p></div>}
            </div>

            <div className="min-w-0 flex-1 text-center sm:text-left">
              <p className={`text-[13px] font-medium leading-5 ${failed ? 'text-red-600' : 'text-zinc-800'}`}>
                {message || (waiting ? L("打开飞书 App 扫一扫确认登录", "Open Feishu / Lark app and scan to sign in") : L("正在准备登录…", "Preparing sign-in…"))}
              </p>
              <p className="mt-1 text-[12px] leading-5 text-zinc-500">
                {L("无需 App ID 或创建机器人；凭证仅保存在本机 SQLite，会话失效时重新扫码即可。", "No bot setup required; credentials remain strictly in local SQLite and can be refreshed anytime.")}
              </p>
              <p className="mt-1.5 text-[11px] text-zinc-400">
                {login?.attempt ? L(`第 ${login.attempt} / 6 次刷新`, `Refresh ${login.attempt} / 6`) : L("扫码后请在手机端确认", "Confirm on your phone after scanning")}
                {login?.state === 'scanned' ? L(" · 已扫码", " · Scanned") : ''}
              </p>
              <div className="mt-4 flex flex-wrap justify-center gap-2 sm:justify-start">
                <Button size="middle" className="!h-9 sm:!h-8" loading={starting} onClick={onStart}>{failed || success ? L("重新生成", "Regenerate") : L("刷新二维码", "Refresh QR")}</Button>
                {canGoBack && <Button size="middle" className="!h-9 sm:!h-8" onClick={onCancel}>{L("取消", "Cancel")}</Button>}
              </div>
            </div>
          </div>
        </div>

        <div className="overflow-hidden rounded-xl border border-zinc-200/80 bg-white">
          <button
            type="button"
            onClick={() => setAdvanced(value => !value)}
            className="flex min-h-[42px] w-full items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors hover:bg-zinc-50/70"
          >
            <span className="text-[12.5px] font-medium text-zinc-700">{L("高级：手动导入飞书网页 Cookie", "Advanced: Import Lark Web Cookie")}</span>
            <span className="text-[11.5px] text-zinc-400">{advanced ? L("收起", "Hide") : L("展开", "Show")}</span>
          </button>
          {advanced && (
            <div className="border-t border-zinc-100 px-4 py-3.5">
              <p className="text-[11.5px] leading-5 text-zinc-500">
                {L("扫码不可用时，可粘贴已登录飞书网页端的完整 Cookie（须含", "If QR is unavailable, paste your full Lark Web Cookie containing")} <code className="rounded bg-zinc-100 px-1 font-mono text-[11px]">session</code>{L("）。", ").")}
              </p>
              <textarea value={cookie} onChange={event => setCookie(event.target.value)} placeholder="session=...; passport_web_did=...; swp_csrf_token=..." className={`${input} min-h-20 resize-y py-2 font-mono text-[12px]`}/>
              <div className="mt-2.5 flex justify-end">
                <Button size="middle" className="!h-9 sm:!h-8" loading={importing} disabled={!cookie.trim()} onClick={onCookieImport}>{L("导入 Cookie", "Import Cookie")}</Button>
              </div>
            </div>
          )}
        </div>

        {inSettingsCenter && onOpenReactionTrigger && (
          <div data-testid="avatar-connect-reaction-moved" className="flex flex-col gap-2 rounded-xl border border-zinc-200/75 bg-zinc-50/70 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-2 text-[12px] leading-5 text-zinc-600">
              <Sparkles size={14} className="mt-0.5 shrink-0 text-accent"/>
              <span>
                {L(
                  "仅需使用「表情触发任务（贴 OK 等表情自动派活）」？该配置已归位至「飞书机器人 › 表情触发」，无需登录个人飞书分身。",
                  "Only need Emoji Trigger? It now lives under Lark Bots › Emoji Trigger — personal Avatar QR sign-in is not required."
                )}
              </span>
            </div>
            <button
              type="button"
              data-testid="avatar-connect-jump-reaction-btn"
              onClick={onOpenReactionTrigger}
              className="ui-press inline-flex min-h-[40px] shrink-0 items-center justify-center gap-1 rounded-lg border border-zinc-200 bg-white px-3 text-[12px] font-medium text-zinc-800 hover:bg-zinc-50 sm:min-h-0 sm:h-8"
            >
              <span>{L("前往表情触发", "Open Emoji Trigger")}</span>
              <ChevronRight size={12}/>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function DraftBlock({
  draft,
  body,
  onBody,
  onSend,
  onDiscard,
  sending,
  discarding,
  accountName,
  accountAvatarUrl
}: {
  draft: LarkAvatarDraft;
  body: string;
  onBody(value: string): void;
  onSend(): void;
  onDiscard(): void;
  sending: boolean;
  discarding: boolean;
  accountName?: string;
  accountAvatarUrl?: string;
}) {
  const L = useBi();
  const draftFlash = useAiFlash();
  if (draft.state === 'sent') {
    const agentReply = Boolean(draft.itemId);
    return (
      <div className="mb-4 flex items-end justify-end gap-2 sm:mb-5 sm:gap-2.5">
        <div className="min-w-0 max-w-[85%] text-right sm:max-w-[78%]">
          <div className="mb-1 flex flex-wrap items-center justify-end gap-2">
            <span className="text-[11px] font-medium text-zinc-700">{agentReply ? L("AI 替身", "AI Avatar") : accountName || L("你", "You")}</span>
            <span className="text-[10px] text-zinc-400">{fullTime(draft.sentAt ?? draft.updatedAt)}</span>
            <span className="rounded-full bg-emerald-50 px-1.5 py-0.5 text-[9px] font-medium text-emerald-700">{L("已发送", "Sent")}</span>
          </div>
          <div className="inline-block whitespace-pre-wrap break-words rounded-2xl rounded-tr-md bg-sky-600 px-3.5 py-2.5 text-left text-[13px] leading-5 text-white">{draft.body}</div>
        </div>
        {agentReply
          ? <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-sky-600 text-white"><Sparkles size={13}/></span>
          : <Avatar name={accountName} src={accountAvatarUrl} size={28}/>}
      </div>
    );
  }
  if (draft.state === 'discarded') {
    return <div className="mb-4 max-w-[85%] rounded-lg border border-dashed border-zinc-200 px-3 py-2 text-[11px] text-zinc-400 sm:mb-5 sm:max-w-[78%]">{L("已丢弃草稿：", "Discarded draft: ")}{draft.body || L("（空）", "(Empty)")}</div>;
  }
  return (
    <div className="mb-4 max-w-[85%] rounded-xl border border-zinc-200 bg-zinc-50/70 p-3 sm:mb-5 sm:max-w-[78%]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-zinc-600"><Sparkles size={12}/>{L("Agent 回复", "Agent Reply")}</span>
        <div className="flex items-center gap-1.5">
          {draft.lastError && <span className="max-w-[180px] truncate text-[10px] text-red-600">{draft.lastError}</span>}
          <AiTextAssistControl
            mode="message_polish"
            variant="pill"
            size="xs"
            popoverSide="top"
            popoverAlign="end"
            value={body}
            onChange={onBody}
            onFlash={draftFlash.triggerFlash}
            resetKey={draft.id}
            context={() => ({
              field: L("飞书 AI 替身待发送草稿", "Lark AI Avatar pending draft"),
              purpose: L("润色或补全即将以本人身份发送到飞书聊天的回复正文，语气自然专业", "Polish or complete the Lark reply in a natural, professional tone")
            })}
            testId={`lark-avatar-draft-ai-${draft.id}`}
          />
        </div>
      </div>
      <textarea className={`${input} mt-2 min-h-20 resize-y bg-white ${draftFlash.flashClass}`} value={body} placeholder={L("AI 没有生成正文，可以手动补充。", "AI did not generate text; enter a reply manually.")} onChange={event => onBody(event.target.value)}/>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button size="small" type="primary" disabled={!body.trim()} loading={sending} onClick={onSend}>{L("确认发送", "Confirm & Send")}</Button>
        <Button size="small" danger loading={discarding} onClick={onDiscard}>{L("丢弃", "Discard")}</Button>
      </div>
    </div>
  );
}

export function LarkAvatarPanel() {
  const L = useBi();
  const locale = useLocale();
  const qc = useQueryClient();
  const { inSettingsCenter, deepLink, navigateDeep, onAdopt } = useSettingsDeepLink('lark-avatar');
  const companion = useCompanion();
  const status = useQuery({ queryKey: ['lark-avatar-status'], queryFn: api.larkAvatarStatus, refetchInterval: 5_000 });
  const config = useQuery({ queryKey: ['lark-avatar-config'], queryFn: api.larkAvatarConfig });
  const larkConfig = useQuery({ queryKey: ['lark-config'], queryFn: api.larkConfig, staleTime: 30_000 });
  const agents = useQuery({ queryKey: ['agents'], queryFn: () => api.agents() });
  const capabilities = useQuery({ queryKey: ['system-capabilities'], queryFn: api.systemCapabilities });
  const connected = Boolean(status.data?.connected);
  const sessionReady = Boolean(status.data?.configured) && status.data?.state !== 'expired';
  const inbox = useQuery({ queryKey: ['lark-avatar-inbox'], queryFn: () => api.larkAvatarInbox(), refetchInterval: 5_000, enabled: sessionReady });
  const drafts = useQuery({ queryKey: ['lark-avatar-drafts'], queryFn: () => api.larkAvatarDrafts(), refetchInterval: 5_000, enabled: sessionReady });
  const [tab, setTab] = useState<Tab>(() => {
    if (deepLink?.subTab === 'overview' || deepLink?.subTab === 'chats' || deepLink?.subTab === 'settings') {
      return deepLink.subTab;
    }
    if (deepLink?.expandAdvancedGroup || deepLink?.fieldAnchor) return 'settings';
    return 'overview';
  });
  const [mobileChatView, setMobileChatView] = useState<'list' | 'detail'>('list');
  const [showConnect, setShowConnect] = useState(false);
  const [region, setRegion] = useState<LarkAvatarRegion>('feishu');
  const [cookie, setCookie] = useState('');
  const [emojiReactions, setEmojiReactions] = useState(() => config.data?.config.emojiReactions !== false);
  const [ackReactionEmoji, setAckReactionEmoji] = useState<string>(() =>
    normalizeAvatarAckEmojiForm(config.data?.config.ackReactionEmoji)
  );
  const [listenMode, setListenMode] = useState<'all' | 'selected'>('all');
  const [listenChats, setListenChats] = useState<string[]>([]);
  const [manualChatIds, setManualChatIds] = useState('');
  const [chatSearch, setChatSearch] = useState('');
  const [inboxMaxItemsInput, setInboxMaxItemsInput] = useState(String(DEFAULT_INBOX_MAX_ITEMS));
  const [inboxCleanupWarnThresholdInput, setInboxCleanupWarnThresholdInput] = useState(String(DEFAULT_INBOX_CLEANUP_WARN_THRESHOLD));
  const [cleanupReminderDismissed, setCleanupReminderDismissed] = useState(false);
  const [bannerCleanupConfirmOpen, setBannerCleanupConfirmOpen] = useState(false);
  const [settingsCleanupConfirm, setSettingsCleanupConfirm] = useState<{ keepLatest: number } | null>(null);
  const [wakeCommands, setWakeCommands] = useState<LarkAvatarWakeCommand[]>([]);
  const [activeWakeTabId, setActiveWakeTabId] = useState<string>('');
  const [createRuleOpen, setCreateRuleOpen] = useState(false);
  const [newRuleKind, setNewRuleKind] = useState<LarkAvatarWakeCommandKind>('prefix');
  const [newRuleToken, setNewRuleToken] = useState('/ask');
  const [newRuleLabel, setNewRuleLabel] = useState('');
  const [newRuleSource, setNewRuleSource] = useState<'preset' | 'clone'>('preset');
  const [selectedKey, setSelectedKey] = useState<string>();
  const [search, setSearch] = useState('');
  const [composer, setComposer] = useState('');
  const [composerSendEpoch, setComposerSendEpoch] = useState(0);
  const [composerUndo, setComposerUndo] = useState<{ canUndo: boolean; undoDepth: number; lastLabel?: string; undoing: boolean; undo: () => void; clearUndo: () => void }>();
  const composerFlash = useAiFlash();
  const [draftBodies, setDraftBodies] = useState<Record<string, string>>({});
  const toast = useToast();
  const messagesRef = useRef<HTMLDivElement>(null);
  const retentionSectionRef = useRef<HTMLDivElement>(null);
  const thresholdInputRef = useRef<HTMLInputElement>(null);
  const autoOpened = useRef(false);

  // 控制消息留存折叠区展开态（便于内部定位与深链展开）
  const [retentionAdvOpen, setRetentionAdvOpen] = useState(false);

  // BUG-02：脏状态快照与远端更新提示
  const [baselineSnapshot, setBaselineSnapshot] = useState<string | null>(null);
  const [baselineWakeMap, setBaselineWakeMap] = useState<Record<string, string>>({});
  const [remoteConfigStale, setRemoteConfigStale] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string>();
  const forceNextHydrateRef = useRef(false);
  const wasShowingConnectRef = useRef(false);
  const dirtyRef = useRef(false);

  const availableChats = useQuery({
    queryKey: ['lark-avatar-chats'],
    queryFn: api.larkAvatarChats,
    enabled: sessionReady && tab === 'settings',
    staleTime: 20_000,
    refetchOnMount: 'always'
  });

  const serializeConfigForm = useCallback((s: {
    region: LarkAvatarRegion;
    emojiReactions: boolean;
    ackReactionEmoji: string;
    listenMode: 'all' | 'selected';
    listenChatsKey: string;
    inboxMaxItemsInput: string;
    inboxCleanupWarnThresholdInput: string;
    wakeCommands: LarkAvatarWakeCommand[];
  }) => JSON.stringify(s), []);

  const buildWakeBaselineMap = useCallback((list: readonly LarkAvatarWakeCommand[]): Record<string, string> => {
    const map: Record<string, string> = {};
    for (const cmd of list) map[cmd.id] = JSON.stringify(cmd);
    return map;
  }, []);

  const defaultAgentForNewRule = useMemo(
    () => agents.data?.[0]?.id || config.data?.config.agentId || 'codex',
    [agents.data, config.data?.config.agentId]
  );

  const defaultWorkspaceForAgent = useCallback((targetAgentId?: string) => {
    const matched = agents.data?.find(item => item.id === targetAgentId);
    return matched?.cwd || capabilities.data?.workingDirectory || '';
  }, [agents.data, capabilities.data?.workingDirectory]);

  const hydrateFromRemoteConfig = useCallback((record: LarkAvatarConfigRecord) => {
    const cfg = record.config;
    const nextListenMode: 'all' | 'selected' = cfg.listenChats.length ? 'selected' : 'all';
    const nextManualChatIds = cfg.listenChats.join(', ');
    const nextInboxMax = String(cfg.inboxMaxItems ?? DEFAULT_INBOX_MAX_ITEMS);
    const nextWarnThreshold = String(cfg.inboxCleanupWarnThreshold ?? DEFAULT_INBOX_CLEANUP_WARN_THRESHOLD);
    const nextListenChatsKey = nextListenMode === 'all' ? '' : splitList(nextManualChatIds).join(',');

    const seed = {
      agentId: cfg.agentId || agents.data?.[0]?.id || 'codex',
      model: cfg.model,
      reasoningEffort: cfg.reasoningEffort,
      workspace: cfg.workspace || defaultWorkspaceForAgent(cfg.agentId || agents.data?.[0]?.id),
      agentTimeoutSeconds: cfg.agentTimeoutSeconds,
      contextMessages: cfg.contextMessages,
      contextScope: cfg.contextScope,
      messageRoute: cfg.messageRoute,
      replyMode: cfg.replyMode,
      replyInTopic: cfg.replyInTopic,
      replyForwardMode: normalizeLarkAvatarReplyForwardMode(cfg.replyForwardMode),
      replySignature: cfg.replySignature
    };
    const rawList = Array.isArray(cfg.wakeCommands) ? cfg.wakeCommands : [];
    const hydratedCommands = rawList.map(cmd => {
      const normalized = normalizeWakeCommandForEditor(cmd, seed);
      if (!normalized.workspace?.trim()) {
        const fallbackDir = defaultWorkspaceForAgent(normalized.agentId);
        if (fallbackDir) return { ...normalized, workspace: fallbackDir };
      }
      return normalized;
    });

    const nextEmojiReactions = cfg.emojiReactions !== false;
    const nextAckReactionEmoji = normalizeAvatarAckEmojiForm(cfg.ackReactionEmoji);
    setRegion(cfg.region);
    setEmojiReactions(nextEmojiReactions);
    setAckReactionEmoji(nextAckReactionEmoji);
    setListenChats(cfg.listenChats);
    setManualChatIds(nextManualChatIds);
    setListenMode(nextListenMode);
    setInboxMaxItemsInput(nextInboxMax);
    setInboxCleanupWarnThresholdInput(nextWarnThreshold);
    setWakeCommands(hydratedCommands);
    setActiveWakeTabId(prev =>
      prev && hydratedCommands.some(item => item.id === prev)
        ? prev
        : hydratedCommands[0]?.id ?? ''
    );
    setCreateRuleOpen(false);
    setRemoteConfigStale(false);

    setBaselineSnapshot(serializeConfigForm({
      region: cfg.region,
      emojiReactions: nextEmojiReactions,
      ackReactionEmoji: nextAckReactionEmoji,
      listenMode: nextListenMode,
      listenChatsKey: nextListenChatsKey,
      inboxMaxItemsInput: nextInboxMax,
      inboxCleanupWarnThresholdInput: nextWarnThreshold,
      wakeCommands: hydratedCommands
    }));
    setBaselineWakeMap(buildWakeBaselineMap(hydratedCommands));
  }, [agents.data, buildWakeBaselineMap, defaultWorkspaceForAgent, serializeConfigForm]);

  const currentSnapshot = useMemo(
    () => serializeConfigForm({
      region,
      emojiReactions,
      ackReactionEmoji,
      listenMode,
      listenChatsKey: listenMode === 'all' ? '' : splitList(manualChatIds).join(','),
      inboxMaxItemsInput,
      inboxCleanupWarnThresholdInput,
      wakeCommands
    }),
    [
      serializeConfigForm,
      region,
      emojiReactions,
      ackReactionEmoji,
      listenMode,
      manualChatIds,
      inboxMaxItemsInput,
      inboxCleanupWarnThresholdInput,
      wakeCommands
    ]
  );

  const dirty = baselineSnapshot !== null && currentSnapshot !== baselineSnapshot;
  dirtyRef.current = dirty;

  // BUG-02：远端同步严格守卫 dirty；如果用户正在编辑，不覆盖表单，仅弹出温和刷新提示条
  useEffect(() => {
    if (!config.data) return;
    if (!forceNextHydrateRef.current && dirtyRef.current) {
      setRemoteConfigStale(true);
      return;
    }
    forceNextHydrateRef.current = false;
    hydrateFromRemoteConfig(config.data);
  }, [config.data?.id, config.data?.updatedAt]); // eslint-disable-line react-hooks/exhaustive-deps

  // 当 agents / capabilities 晚于 config 返回时，为未编辑态下留空的工作目录回填具体默认目录并同步 baseline，避免误报脏状态
  useEffect(() => {
    if (dirtyRef.current || !config.data || wakeCommands.length === 0) return;
    let changed = false;
    const nextCommands = wakeCommands.map(cmd => {
      if (cmd.workspace?.trim()) return cmd;
      const fallbackDir = defaultWorkspaceForAgent(cmd.agentId);
      if (!fallbackDir) return cmd;
      changed = true;
      return { ...cmd, workspace: fallbackDir };
    });
    if (!changed) return;
    setWakeCommands(nextCommands);
    setBaselineSnapshot(serializeConfigForm({
      region,
      emojiReactions,
      ackReactionEmoji,
      listenMode,
      listenChatsKey: listenMode === 'all' ? '' : splitList(manualChatIds).join(','),
      inboxMaxItemsInput,
      inboxCleanupWarnThresholdInput,
      wakeCommands: nextCommands
    }));
    setBaselineWakeMap(buildWakeBaselineMap(nextCommands));
  }, [
    ackReactionEmoji,
    agents.data,
    capabilities.data?.workingDirectory,
    buildWakeBaselineMap,
    config.data,
    defaultWorkspaceForAgent,
    emojiReactions,
    inboxCleanupWarnThresholdInput,
    inboxMaxItemsInput,
    listenMode,
    manualChatIds,
    region,
    serializeConfigForm,
    wakeCommands
  ]);

  // 确保 activeWakeTabId 始终指向有效规则
  useEffect(() => {
    if (wakeCommands.length === 0) {
      if (activeWakeTabId) setActiveWakeTabId('');
      return;
    }
    if (!wakeCommands.some(item => item.id === activeWakeTabId)) {
      setActiveWakeTabId(wakeCommands[0]!.id);
    }
  }, [wakeCommands, activeWakeTabId]);

  // BUG-02：记录是否正处于扫码连接界面；WS 正常波动重连绝不把用户踢回 overview Tab！
  useEffect(() => {
    if (showConnect) wasShowingConnectRef.current = true;
  }, [showConnect]);

  useEffect(() => {
    if (connected) {
      setShowConnect(false);
      if (wasShowingConnectRef.current) {
        wasShowingConnectRef.current = false;
        setTab('overview');
      }
    }
  }, [connected]);

  // 响应配置中心深链：自动切换 subTab（如 'settings'）、选中目标唤醒规则 Tab 及展开留存区；旧表情触发深链自动重定向至飞书机器人域
  useEffect(() => {
    if (!deepLink) return;
    if (
      inSettingsCenter &&
      (deepLink.expandAdvancedGroup === 'reaction-trigger-advanced' ||
        deepLink.subTab === 'reaction-trigger' ||
        (deepLink.fieldAnchor && LEGACY_REACTION_ANCHORS.has(deepLink.fieldAnchor)))
    ) {
      navigateDeep({
        ...deepLink,
        category: 'lark',
        subTab: 'reaction-trigger'
      });
      return;
    }
    if (deepLink.subTab === 'overview' || deepLink.subTab === 'chats' || deepLink.subTab === 'settings') {
      setTab(deepLink.subTab);
    } else if (deepLink.expandAdvancedGroup || deepLink.fieldAnchor) {
      setTab('settings');
    }
    if (deepLink.itemId && wakeCommands.some(cmd => cmd.id === deepLink.itemId)) {
      setActiveWakeTabId(deepLink.itemId);
    } else if (deepLink.fieldAnchor === 'avatar-trigger-prefix') {
      const firstPrefix = wakeCommands.find(cmd => cmd.kind === 'prefix');
      if (firstPrefix) setActiveWakeTabId(firstPrefix.id);
    }
    if (deepLink.expandAdvancedGroup === 'avatar-runtime-advanced' || deepLink.fieldAnchor === 'avatar-inbox-retention') {
      setRetentionAdvOpen(true);
    }
  }, [deepLink, inSettingsCenter, navigateDeep, wakeCommands]);

  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ['lark-avatar-status'] });
    void qc.invalidateQueries({ queryKey: ['lark-avatar-config'] });
    void qc.invalidateQueries({ queryKey: ['lark-avatar-inbox'] });
    void qc.invalidateQueries({ queryKey: ['lark-avatar-drafts'] });
    void qc.invalidateQueries({ queryKey: ['lark-avatar-reaction-diagnostics'] });
  };

  const parsedInboxMaxItems = parseRetentionInput(inboxMaxItemsInput, L("记录保留上限", "Retention Limit"), L("0 表示不限制", "0 = unlimited"));
  const parsedCleanupThreshold = parseRetentionInput(inboxCleanupWarnThresholdInput, L("清理提醒阈值", "Cleanup Warning Threshold"), L("0 表示关闭提醒", "0 = disabled"));
  const wakeValidation = useMemo(
    () => validateWakeCommandsList(wakeCommands, locale),
    [wakeCommands, locale]
  );
  const firstInvalidWakeId = useMemo(
    () => wakeCommands.find(cmd => Boolean(wakeValidation.errorsById[cmd.id]))?.id,
    [wakeCommands, wakeValidation.errorsById]
  );
  const retentionInputError = !parsedInboxMaxItems.ok
    ? parsedInboxMaxItems.error
    : !parsedCleanupThreshold.ok
      ? parsedCleanupThreshold.error
      : undefined;
  const saveValidationError = retentionInputError ?? wakeValidation.firstError;

  const saveConfig = useMutation({
    mutationFn: () => {
      if (!parsedInboxMaxItems.ok) return Promise.reject(new Error(parsedInboxMaxItems.error));
      if (!parsedCleanupThreshold.ok) return Promise.reject(new Error(parsedCleanupThreshold.error));
      if (wakeValidation.firstError) return Promise.reject(new Error(wakeValidation.firstError));
      const preparedWakeCommands = prepareWakeCommandsForSave(wakeCommands);
      return api.saveLarkAvatarConfig({
        region,
        emojiReactions,
        ackReactionEmoji,
        listenChats: listenMode === 'all' ? [] : splitList(manualChatIds),
        inboxMaxItems: parsedInboxMaxItems.value,
        inboxCleanupWarnThreshold: parsedCleanupThreshold.value,
        allowedSenders: [],
        wakeCommands: preparedWakeCommands
      });
    },
    onSuccess: () => {
      forceNextHydrateRef.current = true;
      setBaselineSnapshot(currentSnapshot);
      setBaselineWakeMap(buildWakeBaselineMap(wakeCommands));
      setRemoteConfigStale(false);
      setCleanupReminderDismissed(false);
      setBannerCleanupConfirmOpen(false);
      const msg = L("配置已保存，新规则已生效", "Settings saved and active");
      setSavedNotice(msg);
      toast.show(msg, 'info');
      invalidate();
    }
  });

  const handleLocateInvalidSave = useCallback(() => {
    if (!parsedInboxMaxItems.ok) {
      setRetentionAdvOpen(true);
      focusInvalidField({ fieldId: 'avatar-inbox-max-items' });
      return;
    }
    if (!parsedCleanupThreshold.ok) {
      setRetentionAdvOpen(true);
      focusInvalidField({ fieldId: 'avatar-inbox-cleanup-threshold' });
      return;
    }
    if (firstInvalidWakeId) {
      setActiveWakeTabId(firstInvalidWakeId);
      setCreateRuleOpen(false);
      focusInvalidField({ fieldId: 'avatar-trigger-prefix' });
    }
  }, [parsedInboxMaxItems.ok, parsedCleanupThreshold.ok, firstInvalidWakeId]);

  const handleSaveForGuard = useCallback(async () => {
    if (saveValidationError) {
      handleLocateInvalidSave();
      return false;
    }
    try {
      await saveConfig.mutateAsync();
      return true;
    } catch {
      return false;
    }
  }, [saveValidationError, saveConfig]);

  const handleDiscard = useCallback(() => {
    if (config.data) {
      hydrateFromRemoteConfig(config.data);
    }
    setSavedNotice(undefined);
  }, [config.data, hydrateFromRemoteConfig]);

  const { confirmBeforeSwitch } = useSettingsDirtyGuard('lark-avatar', {
    dirty,
    saving: saveConfig.isPending,
    label: L('AI 飞书分身', 'Lark Avatar'),
    onSave: handleSaveForGuard,
    onDiscard: handleDiscard
  });

  const cleanupInbox = useMutation({
    mutationFn: (keepLatest: number) => api.cleanupLarkAvatarInbox({ keepLatest }),
    onSuccess: result => {
      setBannerCleanupConfirmOpen(false);
      setSettingsCleanupConfirm(null);
      toast.show(formatCleanupSuccessMessage(result), 'info');
      invalidate();
    }
  });
  const startLogin = useMutation({
    mutationFn: (value: LarkAvatarRegion) => api.startLarkAvatarLogin(value),
    onSuccess: snapshot => qc.setQueryData(['lark-avatar-login'], snapshot)
  });
  const cancelLogin = useMutation({
    mutationFn: api.cancelLarkAvatarLogin,
    onSuccess: snapshot => { qc.setQueryData(['lark-avatar-login'], snapshot); setShowConnect(false); }
  });
  const importCookie = useMutation({
    mutationFn: () => api.importLarkAvatarCookie({ cookie, region }),
    onSuccess: () => { setCookie(''); setShowConnect(false); setTab('overview'); invalidate(); }
  });
  const disconnect = useMutation({ mutationFn: api.disconnectLarkAvatar, onSuccess: () => { setShowConnect(false); invalidate(); } });
  const poll = useMutation({ mutationFn: api.pollLarkAvatar, onSuccess: invalidate });
  const reconnect = useMutation({
    mutationFn: api.reconnectLarkAvatar,
    onSuccess: () => {
      toast.show(L('已触发重连，正在恢复长连接与补收', 'Reconnecting WebSocket and catch-up sync'), 'info');
      invalidate();
    }
  });
  const setListening = useMutation({
    mutationFn: (enabled: boolean) => api.setLarkAvatarListening(enabled),
    onSuccess: invalidate
  });
  const loginStatus = useQuery({
    queryKey: ['lark-avatar-login'],
    queryFn: api.pollLarkAvatarLogin,
    enabled: showConnect && !connected,
    refetchInterval: showConnect && !connected ? 2_000 : false,
    retry: false
  });
  useEffect(() => {
    if (loginStatus.data?.state !== 'success') return;
    setShowConnect(false);
    setTab('overview');
    invalidate();
  }, [loginStatus.data?.state]);
  useEffect(() => {
    if (autoOpened.current || status.isPending || config.isPending) return;
    autoOpened.current = true;
    if (status.data?.configured && status.data.state !== 'expired') return;
    const selectedRegion = config.data?.config.region ?? 'feishu';
    setRegion(selectedRegion);
    setShowConnect(true);
    startLogin.mutate(selectedRegion);
  }, [status.isPending, config.isPending, status.data?.configured, status.data?.state]); // eslint-disable-line react-hooks/exhaustive-deps

  const sendDraft = useMutation({
    mutationFn: (draft: LarkAvatarDraft) => api.sendLarkAvatarDraft(draft.id, draftBodies[draft.id] ?? draft.body),
    onSuccess: sent => { setDraftBodies(previous => { const next = { ...previous }; delete next[sent.id]; return next; }); invalidate(); }
  });
  const discardDraft = useMutation({
    mutationFn: (id: string) => api.discardLarkAvatarDraft(id),
    onSuccess: discarded => { setDraftBodies(previous => { const next = { ...previous }; delete next[discarded.id]; return next; }); invalidate(); }
  });
  const manualSend = useMutation({
    mutationFn: async ({ conversation, body }: { conversation: Conversation; body: string }) => {
      const draft = await api.createLarkAvatarDraft({ target: conversation.chatId, body, threadKey: conversation.threadKey });
      return api.sendLarkAvatarDraft(draft.id);
    },
    onSuccess: () => { setComposer(''); setComposerSendEpoch(n => n + 1); invalidate(); }
  });

  const items = inbox.data ?? [];
  const draftList = drafts.data ?? [];
  const itemById = useMemo(() => new Map(items.map(item => [item.id, item])), [items]);
  const conversations = useMemo(() => {
    const map = new Map<string, Conversation>();
    const ensure = (key: string, seed: { threadKey?: string; chatId?: string; title?: string; chatType?: string; avatarUrl?: string; avatarFallbackUrl?: string; at: string; text: string }) => {
      let conversation = map.get(key);
      if (!conversation) {
        conversation = {
          key,
          threadKey: seed.threadKey ?? seed.chatId ?? key,
          chatId: seed.chatId ?? '',
          title: seed.title ?? seed.chatId ?? L("飞书会话", "Lark Chat"),
          chatType: seed.chatType ?? '',
          ...(seed.avatarUrl ? { avatarUrl: seed.avatarUrl } : {}),
          ...(seed.avatarFallbackUrl ? { avatarFallbackUrl: seed.avatarFallbackUrl } : {}),
          items: [],
          drafts: [],
          latestAt: seed.at,
          latestText: seed.text
        };
        map.set(key, conversation);
      }
      if (seed.avatarUrl && !conversation.avatarUrl) conversation.avatarUrl = seed.avatarUrl;
      if (seed.avatarFallbackUrl) conversation.avatarFallbackUrl = seed.avatarFallbackUrl;
      if (seed.at > conversation.latestAt) { conversation.latestAt = seed.at; conversation.latestText = seed.text; }
      return conversation;
    };
    for (const item of items) {
      const key = item.threadKey || `chat:${item.chatId}`;
      const conversation = ensure(key, {
        threadKey: item.threadKey, chatId: item.chatId,
        title: item.chatName || item.senderName || item.chatId,
        chatType: item.chatType,
        avatarUrl: item.chatAvatarUrl || (item.chatType === 'p2p' ? item.senderAvatarUrl : undefined),
        avatarFallbackUrl: item.chatType === 'p2p' ? item.senderAvatarUrl : undefined,
        at: item.occurredAt, text: item.title
      });
      conversation.items.push(item);
    }
    for (const draft of draftList) {
      const item = draft.itemId ? itemById.get(draft.itemId) : undefined;
      const key = draft.threadKey || item?.threadKey || `chat:${draft.target}`;
      const conversation = ensure(key, {
        threadKey: draft.threadKey, chatId: item?.chatId || draft.target,
        title: item?.chatName || item?.senderName || draft.target,
        chatType: item?.chatType,
        avatarUrl: item?.chatAvatarUrl || (item?.chatType === 'p2p' ? item.senderAvatarUrl : undefined),
        avatarFallbackUrl: item?.chatType === 'p2p' ? item.senderAvatarUrl : undefined,
        at: draft.updatedAt, text: draft.body
      });
      conversation.drafts.push(draft);
    }
    for (const conversation of map.values()) {
      conversation.items.sort((left, right) => left.occurredAt.localeCompare(right.occurredAt));
      conversation.drafts.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    }
    return [...map.values()].sort((left, right) => right.latestAt.localeCompare(left.latestAt));
  }, [draftList, itemById, items, L]);

  useEffect(() => {
    if (!conversations.length) { setSelectedKey(undefined); return; }
    if (!selectedKey || !conversations.some(conversation => conversation.key === selectedKey)) setSelectedKey(conversations[0]!.key);
  }, [conversations, selectedKey]);

  const filtered = conversations.filter(conversation => {
    const query = search.trim().toLowerCase();
    return !query || conversation.title.toLowerCase().includes(query) || conversation.latestText.toLowerCase().includes(query);
  });
  const selected = conversations.find(conversation => conversation.key === selectedKey);
  const pendingDrafts = draftList.filter(draft => draft.state === 'pending' || draft.state === 'failed');
  const sentDrafts = draftList.filter(draft => draft.state === 'sent');
  const isTriggerItem = (item: LarkAvatarInboxItem) => {
    if (typeof item.payload?.wakeCommandId === 'string' && item.payload.wakeCommandId.trim()) return true;
    const trimmed = item.title.trim();
    if (wakeCommands.some(cmd => cmd.enabled && cmd.kind === 'prefix' && cmd.token.trim() && trimmed.startsWith(cmd.token.trim()))) return true;
    return wakeCommands.some(cmd => cmd.enabled && cmd.kind === 'mention')
      && item.payload?.atMe === true
      && item.senderId === status.data?.account?.userId;
  };
  const enabledWakeCommands = useMemo(
    () => wakeCommands.filter(cmd => cmd.enabled),
    [wakeCommands]
  );
  const hasMentionRule = useMemo(
    () => wakeCommands.some(cmd => cmd.kind === 'mention'),
    [wakeCommands]
  );
  const activeWakeCommand = useMemo(
    () => wakeCommands.find(cmd => cmd.id === activeWakeTabId) ?? wakeCommands[0],
    [wakeCommands, activeWakeTabId]
  );
  const unusedPrefixPresets = useMemo(() => {
    const usedTokens = new Set(wakeCommands.filter(c => c.kind === 'prefix').map(c => c.token.trim()));
    return QUICK_WAKE_PREFIX_PRESETS.filter(token => !usedTokens.has(token));
  }, [wakeCommands]);
  const newRuleValidation = useMemo(() => {
    if (newRuleKind === 'mention') {
      if (hasMentionRule) {
        return { ok: false as const, error: L('已存在「@我」规则（最多 1 条）', 'An "@Me" rule already exists (max 1)') };
      }
      return { ok: true as const, value: '@self' };
    }
    return validateWakeCommandPrefixToken(newRuleToken, wakeCommands, locale);
  }, [hasMentionRule, locale, newRuleKind, newRuleToken, wakeCommands, L]);

  const openCreateRulePanel = (preferredKind: LarkAvatarWakeCommandKind = 'prefix') => {
    const kind: LarkAvatarWakeCommandKind = preferredKind === 'mention' && !hasMentionRule ? 'mention' : 'prefix';
    setNewRuleKind(kind);
    setNewRuleToken(unusedPrefixPresets[0] ?? '/ask');
    setNewRuleLabel('');
    setNewRuleSource(activeWakeCommand ? 'preset' : 'preset');
    setCreateRuleOpen(true);
  };

  const handleCreateRule = () => {
    if (!newRuleValidation.ok) {
      focusInvalidField({ fieldId: 'wake-new-token' });
      return;
    }
    const created = createWakeCommandRule({
      kind: newRuleKind,
      token: newRuleKind === 'mention' ? '@self' : newRuleValidation.value,
      label: newRuleLabel,
      existingCommands: wakeCommands,
      ...(newRuleSource === 'clone' && activeWakeCommand ? { cloneFrom: activeWakeCommand } : {}),
      fallbackAgentId: defaultAgentForNewRule,
      fallbackWorkspace: defaultWorkspaceForAgent(defaultAgentForNewRule)
    });
    setWakeCommands(prev => [...prev, created]);
    setActiveWakeTabId(created.id);
    setCreateRuleOpen(false);
    setSavedNotice(undefined);
  };

  const handleUpdateWakeCommand = useCallback((next: LarkAvatarWakeCommand) => {
    setWakeCommands(prev => prev.map(item => (item.id === next.id ? next : item)));
    setSavedNotice(undefined);
  }, []);

  const handleDeleteWakeCommand = useCallback((targetId: string) => {
    setWakeCommands(prev => {
      const idx = prev.findIndex(item => item.id === targetId);
      if (idx < 0) return prev;
      const nextList = prev.filter(item => item.id !== targetId);
      const nextActive = nextList[idx]?.id ?? nextList[idx - 1]?.id ?? '';
      setActiveWakeTabId(nextActive);
      return nextList;
    });
    setSavedNotice(undefined);
  }, []);

  const triggerCount = items.filter(isTriggerItem).length;

  const chatOptions = useMemo(() => {
    const map = new Map<string, ChatOption>();
    for (const item of items) {
      if (!item.chatId) continue;
      const current = map.get(item.chatId);
      const type = item.chatType === 'p2p' || item.chatType === 'group' || item.chatType === 'topic'
        ? item.chatType
        : current?.type ?? 'unknown';
      const avatarUrl = item.chatAvatarUrl || current?.avatarUrl || (type === 'p2p' ? item.senderAvatarUrl : undefined);
      const avatarFallbackUrl = type === 'p2p' ? item.senderAvatarUrl || current?.avatarFallbackUrl : undefined;
      map.set(item.chatId, {
        id: item.chatId,
        name: item.chatName || current?.name || item.senderName || item.chatId,
        type,
        ...(avatarUrl ? { avatarUrl } : {}),
        ...(avatarFallbackUrl ? { avatarFallbackUrl } : {}),
        ...(current?.memberCount ? { memberCount: current.memberCount } : {}),
        ...(item.occurredAt ? { lastMessageAt: item.occurredAt } : current?.lastMessageAt ? { lastMessageAt: current.lastMessageAt } : {})
      });
    }
    for (const chat of availableChats.data ?? []) {
      const current = map.get(chat.id);
      map.set(chat.id, {
        ...(current ?? {}),
        ...chat,
        ...(current?.avatarFallbackUrl ? { avatarFallbackUrl: current.avatarFallbackUrl } : {})
      });
    }
    for (const id of listenChats) {
      if (!map.has(id)) map.set(id, { id, name: id, type: 'unknown' });
    }
    return [...map.values()].sort((left, right) =>
      (left.type === 'group' || left.type === 'topic' ? 0 : 1) - (right.type === 'group' || right.type === 'topic' ? 0 : 1)
      || (right.lastMessageAt ?? '').localeCompare(left.lastMessageAt ?? '')
      || left.name.localeCompare(right.name, locale)
    );
  }, [availableChats.data, items, listenChats, locale]);

  const filteredChatOptions = chatOptions.filter(chat => {
    const query = chatSearch.trim().toLowerCase();
    return !query || chat.name.toLowerCase().includes(query) || chat.id.toLowerCase().includes(query);
  });
  const selectChats = (next: string[]) => {
    setListenChats(next);
    setManualChatIds(next.join(', '));
  };
  const toggleChat = (id: string) => {
    selectChats(listenChats.includes(id) ? listenChats.filter(value => value !== id) : [...listenChats, id]);
  };
  const selectedTimeline = selected ? [
    ...selected.items.map(item => ({ kind: 'item' as const, at: item.occurredAt, item })),
    ...selected.drafts.map(draft => ({
      kind: 'draft' as const,
      at: draft.state === 'sent' ? draft.sentAt ?? draft.updatedAt : draft.createdAt,
      draft
    }))
  ].sort((left, right) => left.at.localeCompare(right.at)) : [];

  useEffect(() => {
    if (messagesRef.current) messagesRef.current.scrollTop = messagesRef.current.scrollHeight;
  }, [selectedKey, selected?.items.length, selected?.drafts.length]);

  const listening = status.data?.listening !== false;
  const connectionMeta = useMemo(
    () => describeLarkAvatarConnection(status.data, locale),
    [status.data, locale]
  );
  const currentInboxCount = status.data?.retention?.inboxCount ?? status.data?.counts.inbox ?? items.length;
  const savedInboxMaxItems = status.data?.retention?.inboxMaxItems ?? config.data?.config.inboxMaxItems ?? DEFAULT_INBOX_MAX_ITEMS;
  const savedCleanupWarnThreshold = status.data?.retention?.inboxCleanupWarnThreshold ?? config.data?.config.inboxCleanupWarnThreshold ?? DEFAULT_INBOX_CLEANUP_WARN_THRESHOLD;
  const cleanupReminder = evaluateCleanupReminder({
    inboxCount: currentInboxCount,
    warnThreshold: savedCleanupWarnThreshold,
    dismissed: cleanupReminderDismissed
  });
  const quickKeepLatest = resolveQuickKeepLatest({
    inboxCount: currentInboxCount,
    inboxMaxItems: savedInboxMaxItems,
    warnThreshold: savedCleanupWarnThreshold
  });

  const scrollToField = useCallback((fieldAnchor: string) => {
    window.requestAnimationFrame(() => {
      const el = document.querySelector(`[data-settings-field="${fieldAnchor}"]`);
      if (el instanceof HTMLElement) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });
  }, []);

  const openThresholdSettings = () => {
    setTab('settings');
    setRetentionAdvOpen(true);
    setBannerCleanupConfirmOpen(false);
    window.requestAnimationFrame(() => {
      retentionSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      thresholdInputRef.current?.focus();
    });
  };

  const actionError = [saveConfig.error, cleanupInbox.error, disconnect.error, poll.error, reconnect.error, setListening.error, sendDraft.error, discardDraft.error, manualSend.error, importCookie.error].map(errorText).find(Boolean);

  const openTab = (next: Tab) => {
    if (next === tab) return;
    if (tab === 'settings' && dirty) {
      confirmBeforeSwitch(() => {
        setTab(next);
        if (next === 'chats') setMobileChatView('list');
      });
      return;
    }
    setTab(next);
    if (next === 'chats') setMobileChatView('list');
  };

  const selectConversation = (conversation: Conversation) => {
    setSelectedKey(conversation.key);
    setTab('chats');
    setMobileChatView('detail');
  };
  const inMobileChatDetail = tab === 'chats' && mobileChatView === 'detail' && Boolean(selected);

  // 只读摘要：表情触发已下沉为飞书机器人独立维度配置（#159），此处仅展示只读汇总与跳转引导
  const larkBots = larkConfig.data?.bots ?? [];
  const botEnabledReactions = larkBots
    .map(bot => ({ bot, cfg: bot.reactionTrigger }))
    .filter(item => item.cfg?.enabled === true);
  const hasExplicitBotReactions = larkBots.some(bot => bot.reactionTrigger !== undefined);
  const savedReactionEnabled = hasExplicitBotReactions
    ? botEnabledReactions.length > 0
    : Boolean(config.data?.config.reactionTriggerEnabled);
  const savedReactionEmoji = hasExplicitBotReactions
    ? [...new Set(botEnabledReactions.flatMap(item => item.cfg?.emojis ?? []))].join(', ')
    : resolveReactionTriggerEmojis(config.data?.config).join(', ');
  const savedReactionBotIds = hasExplicitBotReactions
    ? botEnabledReactions.map(item => item.bot.appId)
    : normalizeLarkAvatarReactionBotAppIds(config.data?.config.reactionTriggerBotAppIds);
  const savedReactionBoundNames = hasExplicitBotReactions
    ? botEnabledReactions.map(item => item.bot.name || item.bot.appId)
    : savedReactionBotIds.map(
        id => larkBots.find(bot => bot.appId === id)?.name || id
      );
  const hasMainSession = Boolean(companion.adopted && companion.mainSession);
  const anyEnabledCommandRoutesToMain = enabledWakeCommands.some(cmd => cmd.messageRoute === 'main');
  const allEnabledCommandRouteToMain = enabledWakeCommands.length > 0 && enabledWakeCommands.every(cmd => cmd.messageRoute === 'main');
  const mainSessionMissing = anyEnabledCommandRoutesToMain && !hasMainSession;

  const triggerAdoptMain = useCallback(() => {
    if (onAdopt) {
      onAdopt();
    } else {
      navigateDeep({ category: 'automation', section: 'assistant', fieldAnchor: 'assistant-main-session' });
    }
  }, [onAdopt, navigateDeep]);

  const enabledReplyForwardModes = useMemo(
    () => [...new Set(enabledWakeCommands.map(cmd => normalizeLarkAvatarReplyForwardMode(cmd.replyForwardMode)))],
    [enabledWakeCommands]
  );
  const enabledRuleLabels = useMemo(
    () => enabledWakeCommands.map(cmd => formatWakeCommandTabLabel(cmd, locale)),
    [enabledWakeCommands, locale]
  );

  const pipelineSteps = useMemo(() => {
    const replyStepValue = enabledWakeCommands.length === 0
      ? L('未启用唤醒规则', 'No active rules')
      : enabledReplyForwardModes.length === 1
        ? describeLarkAvatarReplyForwardMode(enabledReplyForwardModes[0]!, locale).label
        : L(`按规则分别生效（${enabledWakeCommands.length} 条）`, `Per rule (${enabledWakeCommands.length} active)`);
    const replyStepHint = enabledWakeCommands.length === 0
      ? L('请先新增或启用至少一条唤醒规则', 'Add or enable at least one wake rule')
      : enabledReplyForwardModes.length === 1
        ? describeLarkAvatarReplyForwardMode(enabledReplyForwardModes[0]!, locale).cardSummary
        : enabledRuleLabels.slice(0, 3).join(' · ');

    return [
      {
        id: 'receive',
        role: 'receive' as const,
        label: L('谁来收', 'Receiver'),
        value: listenMode === 'all'
          ? L('个人分身 · 全部会话', 'Avatar · All Chats')
          : L(`个人分身 · ${listenChats.length} 个会话`, `Avatar · ${listenChats.length} Chat(s)`),
        status: connectionMeta.pipelineStatus,
        hint: connectionMeta.pipelineHint,
        onClick: () => scrollToField(connectionMeta.pipelineStatus === 'ok' ? 'listening-scope' : 'avatar-connection')
      },
      {
        id: 'route',
        role: 'route' as const,
        label: L('进哪聊', 'Session Route'),
        value: enabledWakeCommands.length === 0
          ? L('暂未启用唤醒规则', 'No active wake rules')
          : allEnabledCommandRouteToMain
            ? L('汇入主会话', 'Main Session')
            : anyEnabledCommandRoutesToMain
              ? L('按规则分流（含主会话）', 'Per-Rule (incl. Main)')
              : L('独立分身会话', 'Independent Avatar'),
        status: (mainSessionMissing ? 'blocker' : enabledWakeCommands.length === 0 ? 'warn' : 'ok') as 'ok' | 'warn' | 'blocker',
        hint: mainSessionMissing
          ? L('尚未认领主会话 · 点击立即认领', 'No main session adopted · Click to adopt')
          : enabledWakeCommands.length === 0
            ? L('点击下方添加或启用唤醒规则', 'Add or enable a wake rule below')
            : allEnabledCommandRouteToMain
              ? L(`复用主会话（${companion.name}）上下文`, `Reuses main session (${companion.name})`)
              : L(`${enabledWakeCommands.length} 条规则各自独立生效`, `${enabledWakeCommands.length} independent rule(s) active`),
        onClick: mainSessionMissing
          ? triggerAdoptMain
          : () => scrollToField('avatar-wake-commands')
      },
      {
        id: 'reply',
        role: 'reply' as const,
        label: L('谁来回', 'Reply Delivery'),
        value: replyStepValue,
        status: (enabledWakeCommands.length === 0 ? 'warn' : 'ok') as 'ok' | 'warn',
        hint: replyStepHint,
        onClick: () => scrollToField('avatar-wake-commands')
      }
    ];
  }, [
    L,
    locale,
    listenMode,
    listenChats.length,
    connectionMeta.pipelineStatus,
    connectionMeta.pipelineHint,
    enabledWakeCommands.length,
    enabledReplyForwardModes,
    enabledRuleLabels,
    allEnabledCommandRouteToMain,
    anyEnabledCommandRoutesToMain,
    mainSessionMissing,
    companion.name,
    scrollToField,
    triggerAdoptMain
  ]);

  const retentionAdvCustomized = (inboxMaxItemsInput !== String(DEFAULT_INBOX_MAX_ITEMS) ? 1 : 0)
    + (inboxCleanupWarnThresholdInput !== String(DEFAULT_INBOX_CLEANUP_WARN_THRESHOLD) ? 1 : 0);

  if (config.isPending || status.isPending) {
    return <div className="grid h-full place-items-center text-[12px] text-zinc-500">{L("正在读取飞书替身状态…", "Loading Lark Avatar status…")}</div>;
  }

  if (!sessionReady || showConnect) {
    return <ConnectView
      config={config.data}
      status={status.data}
      open={showConnect}
      setOpen={setShowConnect}
      canGoBack={sessionReady}
      inSettingsCenter={inSettingsCenter}
      region={region}
      login={loginStatus.data}
      starting={startLogin.isPending}
      error={startLogin.error ?? importCookie.error}
      cookie={cookie}
      setCookie={setCookie}
      importing={importCookie.isPending}
      onOpen={() => { setShowConnect(true); startLogin.mutate(region); }}
      onStart={() => startLogin.mutate(region)}
      onRegion={value => { setRegion(value); startLogin.mutate(value); }}
      onCancel={() => cancelLogin.mutate()}
      onCookieImport={() => importCookie.mutate()}
      onOpenReactionTrigger={() => navigateDeep({ category: 'lark', subTab: 'reaction-trigger', fieldAnchor: 'reaction-trigger-enabled' })}
    />;
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className={`${inMobileChatDetail ? 'hidden sm:block' : 'block'} shrink-0 border-b border-zinc-100 px-3.5 py-2.5 sm:px-5 sm:py-3`}>
        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <Avatar name={status.data?.account?.name} src={status.data?.account?.avatarUrl} size={38}/>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2"><h3 className="truncate text-[14px] font-semibold text-zinc-900">{status.data?.account?.name || L("飞书账号", "Lark Account")}</h3><StatusPill status={status.data}/></div>
              <p className="mt-0.5 truncate text-[11px] text-zinc-500">{status.data?.account?.email || status.data?.account?.userId || L(`${status.data?.region === 'lark' ? 'Lark' : '飞书'} WebSocket`, `${status.data?.region === 'lark' ? 'Lark' : 'Feishu'} WebSocket`)}</p>
            </div>
          </div>
          <div className="flex w-full flex-wrap items-center gap-1.5 sm:w-auto sm:gap-2">
            {connectionMeta.canReconnect && (
              <Button
                size="small"
                type="primary"
                data-testid="lark-avatar-reconnect-btn"
                className="!h-10 flex-1 !bg-zinc-900 sm:!h-auto sm:flex-none"
                icon={<Wifi size={12}/>}
                loading={reconnect.isPending}
                onClick={() => reconnect.mutate()}
              >
                {L("立即重连", "Reconnect")}
              </Button>
            )}
            <Button size="small" className="!h-10 flex-1 sm:!h-auto sm:flex-none" icon={<RefreshCw size={12}/>} loading={poll.isPending} disabled={!listening || connectionMeta.kind === 'disabled'} onClick={() => poll.mutate()}>{L("立即同步", "Sync")}</Button>
            <Button size="small" className="!h-10 flex-1 sm:!h-auto sm:flex-none" icon={listening ? <Pause size={12}/> : <Play size={12}/>} loading={setListening.isPending} disabled={connectionMeta.kind === 'disabled' && !listening} onClick={() => setListening.mutate(!listening)}>{listening ? L("暂停监听", "Pause") : L("恢复监听", "Resume")}</Button>
            <Button size="small" className="!h-10 flex-1 sm:!h-auto sm:flex-none" onClick={() => openTab('settings')}>{L("设置", "Settings")}</Button>
          </div>
        </div>
        <div className="mt-2.5 grid grid-cols-3 gap-1 rounded-xl bg-zinc-100 p-1 sm:mt-3 sm:flex sm:w-auto sm:items-center sm:gap-1 sm:rounded-none sm:bg-transparent sm:p-0">
          {([
            ['overview', L("概览", "Overview")],
            ['chats', L("会话", "Chats")],
            ['settings', L("设置", "Settings")]
          ] as const).map(([value, label]) => <button key={value} type="button" data-testid={`lark-avatar-tab-${value}`} onClick={() => openTab(value)} className={`relative flex min-h-[40px] items-center justify-center rounded-lg px-3 py-1.5 text-[13px] font-medium transition-colors sm:min-h-0 sm:text-[12px] ${tab === value ? 'bg-white text-zinc-900 shadow-sm sm:bg-zinc-100 sm:shadow-none' : 'text-zinc-500 hover:text-zinc-800 sm:hover:bg-zinc-50'}`}>{label}{value === 'chats' && pendingDrafts.length > 0 && <span className="ml-1.5 rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] text-amber-700">{pendingDrafts.length}</span>}{value === 'settings' && dirty && <span className="ml-1.5 h-1.5 w-1.5 rounded-full bg-amber-500"/>}</button>)}
        </div>
      </div>

      {actionError && <p className="shrink-0 border-b border-red-100 bg-red-50 px-3.5 py-2 text-[12px] text-red-700 sm:px-5">{actionError}</p>}
      {connectionMeta.kind === 'paused' && !inMobileChatDetail && <div className="flex shrink-0 items-start gap-2 border-b border-amber-100 bg-amber-50 px-3.5 py-2 text-[12px] text-amber-800 sm:items-center sm:px-5"><Pause size={13} className="mt-0.5 shrink-0 sm:mt-0"/><span>{connectionMeta.bannerText}</span></div>}
      {connectionMeta.kind === 'disabled' && !inMobileChatDetail && (
        <div
          role="status"
          data-testid="lark-avatar-disabled-banner"
          className="flex shrink-0 items-start gap-2 border-b border-amber-100 bg-amber-50 px-3.5 py-2 text-[12px] text-amber-800 sm:items-center sm:px-5"
        >
          <AlertTriangle size={13} className="mt-0.5 shrink-0 sm:mt-0"/>
          <span>{connectionMeta.bannerText}</span>
        </div>
      )}
      {(connectionMeta.kind === 'reconnecting' || connectionMeta.kind === 'unconnected') && !inMobileChatDetail && (
        <div
          role="status"
          data-testid="lark-avatar-connection-banner"
          className={`flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2 text-[12px] sm:px-5 ${
            connectionMeta.kind === 'reconnecting'
              ? 'border-sky-100 bg-sky-50 text-sky-900'
              : 'border-amber-200 bg-amber-50 text-amber-900'
          }`}
        >
          <div className="flex min-w-0 flex-1 items-start gap-2 sm:items-center">
            {connectionMeta.kind === 'reconnecting'
              ? <LoaderCircle size={13} className="mt-0.5 shrink-0 animate-spin text-sky-600 sm:mt-0"/>
              : <AlertTriangle size={13} className="mt-0.5 shrink-0 text-amber-600 sm:mt-0"/>}
            <span className="min-w-0">{connectionMeta.bannerText}</span>
          </div>
          <Button
            size="small"
            data-testid="lark-avatar-banner-reconnect-btn"
            loading={reconnect.isPending}
            onClick={() => reconnect.mutate()}
          >
            {L("立即重连", "Reconnect Now")}
          </Button>
        </div>
      )}
      {cleanupReminder.shouldShow && tab !== 'settings' && !inMobileChatDetail && (
        <div
          role="status"
          data-testid="lark-avatar-cleanup-reminder"
          className="border-b border-amber-200 bg-amber-50/80 px-4 py-3 text-[12px] text-amber-900 sm:px-5"
        >
          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-2.5">
              <AlertTriangle size={15} className="mt-0.5 shrink-0 text-amber-600"/>
              <div className="min-w-0">
                <p className="font-medium leading-5 text-amber-900">
                  {L(`当前已保留 ${cleanupReminder.inboxCount} 条消息记录，已超过清理提醒阈值（${cleanupReminder.warnThreshold} 条）`, `Currently storing ${cleanupReminder.inboxCount} messages, exceeding your warning threshold (${cleanupReminder.warnThreshold})`)}
                </p>
                <p className="mt-0.5 text-[11px] leading-4 text-amber-800">
                  {L("记录过多会增加本地加载与存储开销；清理仅删除展示记录，不会重复触发已处理消息。", "Clearing old display records reduces local storage without re-triggering processed messages.")}
                </p>
              </div>
            </div>
            {!bannerCleanupConfirmOpen ? (
              <div className="flex shrink-0 flex-wrap items-center gap-2 pl-6 sm:pl-0">
                <button
                  type="button"
                  onClick={() => setBannerCleanupConfirmOpen(true)}
                  className="inline-flex h-7 items-center gap-1 rounded-lg bg-zinc-900 px-2.5 text-[11px] font-medium text-white transition-opacity hover:opacity-90"
                >
                  <Trash2 size={12}/>{L("立即清理", "Clean Up")}
                </button>
                <button
                  type="button"
                  onClick={openThresholdSettings}
                  className="inline-flex h-7 items-center rounded-lg border border-amber-200 bg-white px-2.5 text-[11px] font-medium text-amber-900 transition-colors hover:bg-amber-100/70"
                >
                  {L("调整阈值", "Adjust Threshold")}
                </button>
                <button
                  type="button"
                  onClick={() => { setCleanupReminderDismissed(true); setBannerCleanupConfirmOpen(false); }}
                  className="inline-flex h-7 items-center rounded-lg px-2 text-[11px] text-amber-800 transition-colors hover:bg-amber-100/70"
                >
                  {L("暂不处理", "Dismiss")}
                </button>
              </div>
            ) : (
              <div className="flex shrink-0 flex-wrap items-center gap-2 pl-6 sm:pl-0">
                {quickKeepLatest > 0 && (
                  <Button
                    size="small"
                    type="primary"
                    loading={cleanupInbox.isPending && cleanupInbox.variables === quickKeepLatest}
                    disabled={cleanupInbox.isPending}
                    onClick={() => cleanupInbox.mutate(quickKeepLatest)}
                    className="!rounded-lg !bg-zinc-900"
                  >
                    {L(`保留最近 ${quickKeepLatest} 条`, `Keep latest ${quickKeepLatest}`)}
                  </Button>
                )}
                <Button
                  size="small"
                  danger
                  loading={cleanupInbox.isPending && cleanupInbox.variables === 0}
                  disabled={cleanupInbox.isPending}
                  onClick={() => cleanupInbox.mutate(0)}
                >
                  {L(`清空全部（${cleanupReminder.inboxCount} 条）`, `Clear all (${cleanupReminder.inboxCount})`)}
                </Button>
                <Button
                  size="small"
                  disabled={cleanupInbox.isPending}
                  onClick={() => setBannerCleanupConfirmOpen(false)}
                >
                  {L("取消", "Cancel")}
                </Button>
              </div>
            )}
          </div>
        </div>
      )}

      {tab === 'overview' && (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3.5 sm:p-5">
          {!listening && <div className="mb-3.5 flex items-start gap-2.5 rounded-xl border border-amber-200/70 bg-amber-50/70 px-3.5 py-3 text-[12px] leading-5 text-amber-900 sm:mb-4 sm:px-4"><Pause size={15} className="mt-0.5 shrink-0"/><div><p className="font-medium">{L("当前处于暂停状态", "Currently Paused")}</p><p className="mt-0.5 text-amber-800">{L("新的飞书消息不会被读取，也不会触发 Agent。点击上方「恢复监听」后会重新连接 WebSocket 并继续定时补拉。", "New Lark messages won't be read or trigger Agents. Click \"Resume\" above to reconnect.")}</p></div></div>}
          <div className="mb-3.5 rounded-xl border border-sky-100 bg-sky-50/60 px-3.5 py-3 text-[12px] leading-5 text-sky-900 sm:mb-4 sm:px-4">
            {enabledRuleLabels.length > 0
              ? L(
                  `当前已启用 ${enabledRuleLabels.length} 条唤醒规则：${enabledRuleLabels.join('、')}。在飞书聊天里以对应前缀或 @自己 开头即可触发，可在「设置」中自由增删唤醒规则并独立配置模型、上下文与回复方式。同步状态：${connectionMeta.syncStatusLabel}。`,
                  `${enabledRuleLabels.length} wake rule(s) active: ${enabledRuleLabels.join(', ')}. Trigger in Lark with any enabled prefix or @self, and add/edit rules independently in Settings. Sync status: ${connectionMeta.syncStatusLabel}.`
                )
              : L(
                  `当前未启用任何唤醒规则，飞书消息暂不会触发 Agent。请前往「设置」添加或启用唤醒规则。同步状态：${connectionMeta.syncStatusLabel}。`,
                  `No wake rules are currently enabled; Lark messages won't trigger the Agent until you add or enable a rule in Settings. Sync status: ${connectionMeta.syncStatusLabel}.`
                )}
          </div>
          <div className="grid grid-cols-2 gap-2.5 sm:gap-3 lg:grid-cols-4">
            <Stat label={L("收到消息", "Received")} value={currentInboxCount} hint={formatRetentionSummary(savedInboxMaxItems, locale)}/>
            <Stat label={L("会话", "Chats")} value={conversations.length}/>
            <Stat
              label={L("AI 触发", "AI Triggers")}
              value={triggerCount}
              hint={enabledRuleLabels.length ? enabledRuleLabels.slice(0, 3).join(' / ') : L("未启用唤醒规则", "No active rules")}
            />
            <Stat label={L("已发送", "Sent")} value={sentDrafts.length} hint={pendingDrafts.length ? L(`${pendingDrafts.length} 条待补发`, `${pendingDrafts.length} pending`) : L("全部已送达", "All delivered")}/>
          </div>
          <div className="mt-4 grid gap-4 sm:mt-5 sm:gap-5 lg:grid-cols-[minmax(0,1.35fr)_minmax(280px,.65fr)]">
            <section className={`${section} overflow-hidden`}>
              <div className="flex items-center justify-between border-b border-zinc-100 px-3.5 py-3 sm:px-4"><h3 className="text-[13px] font-semibold text-zinc-900">{L("最近会话", "Recent Chats")}</h3><button type="button" onClick={() => openTab('chats')} className="text-[11px] text-zinc-500 hover:text-zinc-900">{L("全部会话", "All Chats")}</button></div>
              {conversations.length ? <div className="divide-y divide-zinc-100">{conversations.slice(0, 6).map(conversation => <button key={conversation.key} type="button" onClick={() => selectConversation(conversation)} className="flex w-full items-center gap-3 px-3.5 py-3 text-left hover:bg-zinc-50 sm:px-4"><Avatar name={conversation.title} src={conversation.avatarUrl} fallbackSrc={conversation.avatarFallbackUrl} size={32}/><div className="min-w-0 flex-1"><div className="flex items-center justify-between gap-2"><span className="truncate text-[12px] font-medium text-zinc-800">{conversation.title}</span><span className="shrink-0 text-[10px] text-zinc-400">{timeLabel(conversation.latestAt)}</span></div><p className="mt-0.5 truncate text-[11px] text-zinc-500">{conversation.latestText || L("暂无消息", "No messages")}</p></div><ChevronRight size={14} className="shrink-0 text-zinc-300 sm:hidden"/></button>)}</div> : <div className="px-4 py-10 text-center text-[12px] text-zinc-400">{L("还没有收到消息", "No messages received yet")}</div>}
            </section>
            <section className={`${section} overflow-hidden`}>
              <div className="border-b border-zinc-100 px-3.5 py-3 sm:px-4"><h3 className="text-[13px] font-semibold text-zinc-900">{L("最近发送", "Recent Replies")}</h3></div>
              {sentDrafts.length ? <div className="divide-y divide-zinc-100">{sentDrafts.slice(0, 5).map(draft => {
                const conversation = conversations.find(item => item.drafts.some(value => value.id === draft.id));
                return <button key={draft.id} type="button" onClick={() => { if (conversation) selectConversation(conversation); }} className="block w-full px-3.5 py-3 text-left hover:bg-zinc-50 sm:px-4"><div className="flex items-center justify-between gap-2"><span className="truncate text-[11px] font-medium text-zinc-700">{conversation?.title || draft.target}</span><span className="shrink-0 text-[10px] text-zinc-400">{timeLabel(draft.updatedAt)}</span></div><p className="mt-1 line-clamp-2 text-[11px] leading-4 text-zinc-500">{draft.body || L("等待补充正文", "Needs reply text")}</p></button>;
              })}</div> : <div className="px-4 py-10 text-center text-[12px] text-zinc-400">{L("还没有发送记录", "No sent replies yet")}</div>}
            </section>
          </div>
        </div>
      )}

      {tab === 'chats' && (
        <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
          <aside
            data-testid="lark-avatar-chat-list"
            className={`${mobileChatView === 'detail' && selected ? 'hidden sm:flex' : 'flex'} min-h-0 flex-1 flex-col sm:w-[270px] sm:flex-none sm:border-r sm:border-zinc-100`}
          >
            <div className="shrink-0 p-3"><div className="relative"><Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400 sm:left-2.5 sm:h-[13px] sm:w-[13px]"/><input value={search} onChange={event => setSearch(event.target.value)} placeholder={L("搜索会话", "Search chats")} className="h-11 w-full rounded-xl bg-zinc-100 pl-9 pr-3 text-[16px] text-zinc-800 outline-none placeholder:text-zinc-400 sm:h-8 sm:rounded-lg sm:pl-8 sm:text-[12px]"/></div></div>
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:pb-2">
              {filtered.map(conversation => <button key={conversation.key} type="button" data-testid={`chat-list-item-${conversation.chatId}`} onClick={() => { setSelectedKey(conversation.key); setMobileChatView('detail'); }} className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-3 text-left transition-colors sm:items-start sm:rounded-lg sm:py-2.5 ${conversation.key === selectedKey ? 'bg-zinc-100' : 'hover:bg-zinc-50'}`}><Avatar name={conversation.title} src={conversation.avatarUrl} fallbackSrc={conversation.avatarFallbackUrl} size={36}/><div className="min-w-0 flex-1"><div className="flex items-center justify-between gap-2"><span className="truncate text-[13px] font-medium text-zinc-800 sm:text-[12px]">{conversation.title}</span><span className="shrink-0 text-[10px] text-zinc-400 sm:text-[9px]">{timeLabel(conversation.latestAt)}</span></div><p className="mt-0.5 truncate text-[12px] text-zinc-500 sm:text-[11px]">{conversation.latestText || L("暂无消息", "No messages")}</p>{conversation.drafts.some(draft => draft.state === 'pending' || draft.state === 'failed') && <span className="mt-1 inline-flex items-center gap-1 text-[10px] text-amber-700"><Sparkles size={10}/>{L("有回复待补发", "Pending draft(s)")}</span>}</div><ChevronRight size={15} className="shrink-0 text-zinc-300 sm:hidden"/></button>)}
              {!filtered.length && <p className="px-3 py-10 text-center text-[12px] text-zinc-400 sm:text-[11px]">{search ? L("没有匹配的会话", "No matching chats") : L("还没有会话", "No chats yet")}</p>}
            </div>
          </aside>
          <section
            data-testid="lark-avatar-chat-detail"
            className={`${mobileChatView === 'detail' && selected ? 'flex' : 'hidden sm:flex'} min-h-0 min-w-0 flex-1 flex-col`}
          >
            {selected ? <>
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-zinc-100 px-3 py-2.5 sm:px-4 sm:py-3">
                <div className="flex min-w-0 items-center gap-2">
                  <button
                    type="button"
                    data-testid="mobile-chat-back"
                    aria-label={L("返回会话列表", "Back to chats")}
                    onClick={() => setMobileChatView('list')}
                    className="grid h-11 w-11 shrink-0 place-items-center rounded-xl text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900 sm:hidden"
                  >
                    <ArrowLeft size={18}/>
                  </button>
                  <Avatar name={selected.title} src={selected.avatarUrl} fallbackSrc={selected.avatarFallbackUrl} size={30}/>
                  <div className="min-w-0">
                    <h3 className="truncate text-[13px] font-semibold text-zinc-900">{selected.title}</h3>
                    <p className="truncate text-[10px] text-zinc-400">{selected.chatType === 'p2p' ? L("私聊", "DM") : selected.chatType === 'group' ? L("群聊", "Group") : selected.chatType || L("飞书会话", "Lark Chat")} · {selected.items.length} {L("条消息", "messages")}{selected.drafts.length ? L(` · ${selected.drafts.length} 条回复`, ` · ${selected.drafts.length} replies`) : ''}</p>
                  </div>
                </div>
                <span className="hidden shrink-0 text-[10px] text-zinc-400 sm:inline">{pendingDrafts.filter(draft => selected.drafts.some(value => value.id === draft.id)).length} {L("条待补发", "pending")}</span>
              </div>
              <div ref={messagesRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-zinc-50/40 px-3.5 py-3.5 sm:px-5 sm:py-4">
                {selectedTimeline.length ? <>
                  {selectedTimeline.map(entry => {
                    if (entry.kind === 'draft') {
                      const draft = entry.draft;
                      return <div key={draft.id}><DraftBlock draft={draft} body={draftBodies[draft.id] ?? draft.body} onBody={value => setDraftBodies(previous => ({ ...previous, [draft.id]: value }))} onSend={() => sendDraft.mutate(draft)} onDiscard={() => discardDraft.mutate(draft.id)} sending={sendDraft.isPending && sendDraft.variables?.id === draft.id} discarding={discardDraft.isPending && discardDraft.variables === draft.id} accountName={status.data?.account?.name} accountAvatarUrl={status.data?.account?.avatarUrl}/></div>;
                    }
                    const item = entry.item;
                    const isTrigger = isTriggerItem(item);
                    const wakeTagRaw = typeof item.payload?.wakeCommandLabel === 'string' && item.payload.wakeCommandLabel.trim()
                      ? item.payload.wakeCommandLabel.trim()
                      : typeof item.payload?.wakeCommandToken === 'string' && item.payload.wakeCommandToken.trim()
                        ? item.payload.wakeCommandToken.trim()
                        : '';
                    const wakeTag = wakeTagRaw === '@我' || wakeTagRaw === '@self' ? L('@我', '@Me') : wakeTagRaw;
                    const own = Boolean(item.senderId && item.senderId === status.data?.account?.userId);
                    return <div key={item.id} className={`mb-4 flex items-start gap-2 sm:mb-5 sm:gap-2.5 ${own ? 'flex-row-reverse' : ''}`}>
                      <Avatar name={item.senderName || selected.title} src={item.senderAvatarUrl} size={28}/>
                      <div className={`min-w-0 max-w-[85%] sm:max-w-[78%] ${own ? 'text-right' : ''}`}>
                        <div className={`mb-1 flex flex-wrap items-center gap-1.5 sm:gap-2 ${own ? 'justify-end' : ''}`}><span className="text-[11px] font-medium text-zinc-700">{item.senderName || selected.title}</span><span className="text-[10px] text-zinc-400">{fullTime(item.occurredAt)}</span>{isTrigger && <span className="rounded-full bg-sky-50 px-1.5 py-0.5 text-[9px] font-medium text-sky-700">{L("Agent 触发", "Agent Trigger")}{wakeTag ? ` · ${wakeTag}` : ''}</span>}</div>
                        <div className={`inline-block whitespace-pre-wrap break-words rounded-2xl px-3 py-2 text-left text-[13px] leading-5 sm:px-3.5 sm:py-2.5 ${own ? 'rounded-tr-md bg-sky-600 text-white' : 'rounded-tl-md border border-zinc-200 bg-white text-zinc-800'}`}>{item.title || item.summary}</div>
                      </div>
                    </div>;
                  })}
                </> : <div className="grid h-full place-items-center text-center"><div><MessageCircle size={26} className="mx-auto text-zinc-300"/><p className="mt-2 text-[12px] text-zinc-400">{L("这个会话还没有消息", "No messages in this chat yet")}</p></div></div>}
              </div>
              <div className="shrink-0 border-t border-zinc-100 p-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] sm:p-3">
                {composerUndo?.canUndo && (
                  <div className="mb-1.5 flex justify-end">
                    <AiUndoCapsule
                      undoDepth={composerUndo.undoDepth}
                      lastLabel={composerUndo.lastLabel}
                      undoing={composerUndo.undoing}
                      onUndo={composerUndo.undo}
                      onDismiss={composerUndo.clearUndo}
                    />
                  </div>
                )}
                <div className={`flex items-end gap-1.5 rounded-xl border border-zinc-200 bg-white p-2 focus-within:border-zinc-400 ${composerFlash.flashClass}`}>
                  <textarea value={composer} onChange={event => setComposer(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); if (composer.trim() && !manualSend.isPending) manualSend.mutate({ conversation: selected, body: composer }); } }} rows={1} placeholder={L(`发送给 ${selected.title}…`, `Message ${selected.title}…`)} className="max-h-28 min-h-8 flex-1 resize-none bg-transparent px-2 py-1.5 text-[13px] leading-5 text-zinc-800 outline-none placeholder:text-zinc-400 sm:text-[12px]"/>
                  <AiTextAssistControl
                    mode="message_polish"
                    variant="icon"
                    size="sm"
                    popoverSide="top"
                    popoverAlign="end"
                    value={composer}
                    onChange={setComposer}
                    onFlash={composerFlash.triggerFlash}
                    hideInlineUndo
                    onUndoStateChange={setComposerUndo}
                    resetKey={`${selected.key}:${composerSendEpoch}`}
                    disabled={manualSend.isPending}
                    ariaLabel={L("AI 润色飞书消息", "AI polish Lark message")}
                    context={() => ({
                      field: L("飞书聊天回复输入框", "Lark chat reply input"),
                      purpose: L("以本人身份发送给飞书私聊或群聊的自然得体消息", "Natural message sent as yourself to a Lark DM or group"),
                      groupName: selected.title,
                      recentMessages: selected.items.slice(-6).map(item => ({
                        role: item.senderName || L("成员", "members"),
                        text: item.title || item.summary || ''
                      })).filter(entry => entry.text.trim())
                    })}
                    testId="lark-avatar-composer-ai"
                  />
                  <button type="button" aria-label={L("发送消息", "Send message")} disabled={!composer.trim() || manualSend.isPending} onClick={() => manualSend.mutate({ conversation: selected, body: composer })} className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-zinc-900 text-white transition-opacity hover:bg-zinc-800 disabled:opacity-30 sm:h-8 sm:w-8"><Send size={15} className="sm:h-[13px] sm:w-[13px]"/></button>
                </div>
              </div>
            </> : <div className="grid h-full place-items-center text-center"><div><MessageCircle size={28} className="mx-auto text-zinc-300"/><p className="mt-2 text-[12px] text-zinc-400">{L("选择左侧会话查看消息", "Select a chat on the left to view messages")}</p></div></div>}
          </section>
        </div>
      )}

      {tab === 'settings' && (
        <div className="flex min-h-0 flex-1 flex-col bg-white">
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-5 sm:px-6">
            <div className="mx-auto max-w-3xl space-y-4">
              {/* BUG-02：远端同步更新温和提示条（不覆盖未保存草稿） */}
              {remoteConfigStale && (
                <div
                  role="status"
                  data-testid="lark-avatar-remote-stale-banner"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-blue-200 bg-blue-50/75 px-3.5 py-2.5 text-[12px] text-blue-800"
                >
                  <span>{L("检测到远端分身配置已更新；已保留你当前未保存的编辑。", "Remote avatar settings changed; your unsaved edits were preserved.")}</span>
                  <button
                    type="button"
                    onClick={() => { if (config.data) hydrateFromRemoteConfig(config.data); }}
                    className="inline-flex h-7 items-center gap-1 rounded-lg border border-blue-200 bg-white px-2.5 text-[11.5px] font-medium text-blue-700 hover:bg-blue-50"
                  >
                    <RefreshCw size={11}/>
                    <span>{L("重新载入远端配置", "Reload remote")}</span>
                  </button>
                </div>
              )}

              {/* 顶部极简链路条：实时联动在线 Bot 与主会话状态 */}
              <SettingsPipelineStrip
                title={L('飞书分身实时消息链路（点击异常节点一键修复）', 'Lark Avatar Message Pipeline (click any issue to fix)')}
                steps={pipelineSteps}
              />

              {/* =================================================================
                  区块 1：分身基础设置（账号连接、收消息范围、已读回执、消息留存清理）
                 ================================================================= */}
              <section className="space-y-3" data-testid="avatar-basic-settings-section">
                <div className="flex flex-wrap items-baseline justify-between gap-2 px-0.5">
                  <div>
                    <h3 className="text-[13px] font-semibold tracking-[-.01em] text-zinc-900">
                      {L('分身基础设置', 'Basic Avatar Settings')}
                    </h3>
                    <p className="mt-0.5 text-[11.5px] leading-4 text-zinc-500">
                      {L('管理账号连接、监听范围与已读确认表情；Agent、模型、工作区与回复策略紧随其后按唤醒规则独立配置。', 'Account connection, listening scope, and read-receipt emoji. Agent, model, workspace, and reply rules follow directly below.')}
                    </p>
                  </div>
                </div>

                {/* 基础 #1：账号与连接状态 */}
                <SettingsCard fieldId="avatar-connection">
                  <SettingsSectionHeader
                    icon={Settings2}
                    title={L("账号与连接", "Account & Connection")}
                    description={connectionMeta.cardDescription}
                    badge={<StatusPill status={status.data}/>}
                  />
                  <div className="grid gap-x-6 gap-y-3 rounded-xl bg-zinc-50/80 px-4 py-3 sm:grid-cols-2">
                    <div><span className={field}>{L("当前账号", "Account")}</span><p className="mt-1 text-[12px] font-medium text-zinc-800">{status.data?.account?.name || L("飞书账号", "Lark Account")}</p></div>
                    <div><span className={field}>{L("用户 ID", "User ID")}</span><p className="mt-1 truncate font-mono text-[11px] text-zinc-600">{status.data?.account?.userId || '—'}</p></div>
                    <div><span className={field}>{L("实时长连接", "Live Link")}</span><p className="mt-1 text-[12px] font-medium text-zinc-700">{connectionMeta.liveLinkLabel}</p><p className="mt-0.5 text-[10px] text-zinc-400">{status.data?.region === 'lark' ? L("Lark 国际版", "Lark International") : L("飞书中国版", "Feishu China")}</p></div>
                    <div><span className={field}>{L("同步", "Sync")}</span><p className="mt-1 text-[12px] font-medium text-zinc-700">{connectionMeta.syncStatusLabel}</p><p className="mt-0.5 text-[10px] text-zinc-400">{status.data?.lastSyncedAt ? L(`最近 ${fullTime(status.data.lastSyncedAt)}`, `Synced ${fullTime(status.data.lastSyncedAt)}`) : L("等待首次同步", "Waiting for first sync")}</p></div>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    {connectionMeta.canReconnect && (
                      <Button size="small" type="primary" className="!bg-zinc-900" icon={<Wifi size={12}/>} loading={reconnect.isPending} onClick={() => reconnect.mutate()}>{L("立即重连", "Reconnect")}</Button>
                    )}
                    <Button size="small" icon={listening ? <Pause size={12}/> : <Play size={12}/>} loading={setListening.isPending} disabled={connectionMeta.kind === 'disabled' && !listening} onClick={() => setListening.mutate(!listening)}>{listening ? L("暂停监听", "Pause") : L("恢复监听", "Resume")}</Button>
                    <Button size="small" onClick={() => { setShowConnect(true); startLogin.mutate(region); }}>{L("重新扫码", "Re-scan QR")}</Button>
                    <Button size="small" danger loading={disconnect.isPending} onClick={() => disconnect.mutate()}>{L("断开账号", "Disconnect")}</Button>
                    <span className="ml-auto text-[10.5px] text-zinc-400">{L("凭证仅保存在本机 SQLite", "Credentials stored locally in SQLite only")}</span>
                  </div>
                </SettingsCard>

                {/* 基础 #2：收消息范围 */}
                <SettingsCard fieldId="listening-scope">
                  <SettingsSectionHeader
                    icon={Users}
                    title={L("收消息范围", "Listening Scope")}
                    description={L("决定读取哪些会话的消息和上下文。默认监听账号可见的全部会话。", "Choose which chats are monitored. Defaults to all visible chats.")}
                    badge={<SettingsStatusPill tone="neutral" size="xs">{listenMode === 'all' ? L("全部会话", "All Chats") : L(`已选 ${listenChats.length} 个`, `${listenChats.length} selected`)}</SettingsStatusPill>}
                  />
                  <Segmented<'all' | 'selected'> ariaLabel={L("消息监听范围", "Listening Scope")} value={listenMode} onChange={setListenMode} options={[{ value: 'all', label: L("全部会话", "All Chats") }, { value: 'selected', label: L("指定会话", "Specific Chats") }]}/>
                  {listenMode === 'all' ? (
                    <div className="mt-3 flex items-start gap-2.5 rounded-xl border border-emerald-100 bg-emerald-50/60 px-3.5 py-2.5 text-emerald-900"><Wifi size={14} className="mt-0.5 shrink-0"/><div><p className="text-[12px] font-medium">{L("正在监听全部会话", "Monitoring all chats")}</p><p className="mt-0.5 text-[11px] leading-5 text-emerald-700">{L("群聊和私聊都会进入上下文，并在每次触发时读取最近消息。", "Both groups and DMs are tracked for context when triggered.")}</p></div></div>
                  ) : (
                    <div className="mt-3 space-y-3">
                      {listenChats.length > 0 && <div className="flex flex-wrap gap-1.5">{listenChats.map(id => {
                        const chat = chatOptions.find(item => item.id === id);
                        return <span key={id} className="inline-flex min-h-[36px] max-w-full items-center gap-1.5 rounded-xl border border-zinc-200 bg-zinc-50 py-1 pl-2.5 pr-1 text-[12px] text-zinc-700 sm:min-h-0 sm:rounded-lg sm:pl-2 sm:text-[11px]"><span className="max-w-[220px] truncate sm:max-w-[240px]">{chat && chat.type !== 'unknown' ? chat.name : id}</span><button type="button" aria-label={L(`移除 ${chat?.name || id}`, `Remove ${chat?.name || id}`)} onClick={() => toggleChat(id)} className="grid h-8 w-8 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-200 hover:text-zinc-700 sm:h-4 sm:w-4 sm:rounded"><X size={13} className="sm:h-[10px] sm:w-[10px]"/></button></span>;
                      })}</div>}
                      <div className="overflow-hidden rounded-xl border border-zinc-200">
                        <div className="flex items-center gap-2 border-b border-zinc-100 bg-zinc-50/70 p-2">
                          <div className="relative min-w-0 flex-1"><Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400 sm:left-2.5 sm:h-[13px] sm:w-[13px]"/><input value={chatSearch} onChange={event => setChatSearch(event.target.value)} placeholder={L("搜索群名或 Chat ID", "Search group name or Chat ID")} className="h-11 w-full rounded-xl border border-zinc-200 bg-white pl-9 pr-3 text-[16px] text-zinc-800 outline-none placeholder:text-zinc-400 focus:border-zinc-400 sm:h-8 sm:rounded-lg sm:pl-8 sm:text-[12px]"/></div>
                          <button type="button" disabled={availableChats.isFetching} onClick={() => void availableChats.refetch()} className="grid h-11 w-11 shrink-0 place-items-center rounded-xl text-zinc-500 hover:bg-zinc-200 disabled:opacity-40 sm:h-8 sm:w-8 sm:rounded-lg" aria-label={L("刷新会话列表", "Refresh chat list")}><RefreshCw size={15} className={`${availableChats.isFetching ? 'animate-spin' : ''} sm:h-[13px] sm:w-[13px]`}/></button>
                        </div>
                        <div className="max-h-[240px] overflow-y-auto p-1.5">
                          {filteredChatOptions.map(chat => {
                            const checked = listenChats.includes(chat.id);
                            return <button key={chat.id} type="button" onClick={() => toggleChat(chat.id)} className={`flex min-h-[52px] w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors sm:min-h-0 sm:rounded-lg ${checked ? 'bg-zinc-100' : 'hover:bg-zinc-50'}`}><Avatar name={chat.name} src={chat.avatarUrl} fallbackSrc={chat.avatarFallbackUrl} size={30}/><div className="min-w-0 flex-1"><p className="truncate text-[13px] font-medium text-zinc-800 sm:text-[12px]">{chat.name}</p><p className="truncate text-[10.5px] text-zinc-400 sm:text-[10px]">{chatTypeText(chat.type, locale)}{chat.memberCount ? L(` · ${chat.memberCount} 人`, ` · ${chat.memberCount} members`) : ''} · {chat.id}</p></div><span className={`grid h-5 w-5 shrink-0 place-items-center rounded-full border ${checked ? 'border-zinc-900 bg-zinc-900 text-white' : 'border-zinc-300 text-transparent'}`}><Check size={11}/></span></button>;
                          })}
                          {!filteredChatOptions.length && <div className="px-3 py-8 text-center text-[11px] text-zinc-400">{availableChats.isFetching ? L("正在读取飞书会话…", "Loading Lark chats…") : chatSearch ? L("没有匹配的会话", "No matching chats") : L("暂无可选会话，可使用下方手动输入", "No chats found; enter a Chat ID manually below")}</div>}
                        </div>
                      </div>
                      <details className="group rounded-xl border border-zinc-200 px-3 py-2">
                        <summary className="flex cursor-pointer list-none items-center justify-between text-[11px] font-medium text-zinc-500"><span className="inline-flex items-center gap-1.5"><Hash size={12}/>{L("手动输入 Chat ID", "Enter Chat ID manually")}</span><span className="text-[10px] text-zinc-400 group-open:hidden">{L("展开", "Expand")}</span><span className="hidden text-[10px] text-zinc-400 group-open:inline">{L("收起", "Collapse")}</span></summary>
                        <input className={`${input} font-mono`} value={manualChatIds} placeholder="oc_1, oc_2" onChange={event => setManualChatIds(event.target.value)} onBlur={() => setListenChats(splitList(manualChatIds))}/>
                        <p className="mt-1 text-[10px] leading-4 text-zinc-400">{L("留空并切到「全部会话」可监听所有会话。", "Leave blank and switch to \"All Chats\" to monitor everything.")}</p>
                      </details>
                    </div>
                  )}
                </SettingsCard>

                {/* 基础 #3：收到消息贴确认表情（已读回执） */}
                <SettingsCard padding="sm" fieldId="emoji-reactions">
                  <div className="flex items-center justify-between gap-4">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <p className="text-[13px] font-medium text-zinc-900">{L("收到消息贴确认表情（已读回执）", "Arrival Ack Emoji (Read Receipt)")}</p>
                        <SettingsStatusPill tone="neutral" size="xs">{L("仅作已读回执，非表情触发任务", "Read receipt only · Not a trigger")}</SettingsStatusPill>
                      </div>
                      <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">{L("触发后由替身在原消息上贴 1 个指定表情作为「已收到」反馈；这与「飞书机器人 › 表情触发」完全独立。", "Reacts with 1 chosen emoji as an acknowledgement receipt after trigger; completely independent from Lark Bots › Emoji Trigger.")}</p>
                    </div>
                    <Switch
                      size="small"
                      className="shrink-0"
                      data-testid="avatar-ack-reaction-switch"
                      aria-label={L("收到消息贴确认表情", "Arrival Ack Emoji")}
                      checked={emojiReactions}
                      onChange={setEmojiReactions}
                    />
                  </div>
                  {emojiReactions && (
                    <div
                      className="mt-3 flex flex-col gap-2 border-t border-zinc-100 pt-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                      data-testid="avatar-ack-reaction-emoji-field"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="text-[12px] font-medium text-zinc-800">{L("确认表情", "Ack Emoji")}</p>
                        <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">
                          {L("触发后固定贴此单个飞书表情；支持搜索常用预设或直接输入合法飞书 emoji_type 代码。", "Posts this single fixed Lark emoji on trigger; search presets or enter any valid Lark emoji_type code.")}
                        </p>
                      </div>
                      <div className="w-full shrink-0 sm:w-[280px]">
                        <ReactionEmojiPicker
                          value={ackReactionEmoji}
                          onChange={code => setAckReactionEmoji(normalizeAvatarAckEmojiForm(code))}
                          allowEmpty={false}
                          searchable
                          className=""
                          testId="avatar-ack-reaction-emoji-picker"
                          ariaLabel={L("收到消息确认表情", "Arrival Ack Emoji")}
                        />
                      </div>
                    </div>
                  )}
                </SettingsCard>
              </section>

              {/* =================================================================
                  区块 2：唤醒规则配置（核心 AI 执行与回复策略，动态可自由增删 Tab）
                 ================================================================= */}
              <section
                className="space-y-3.5 pt-1"
                data-settings-field="avatar-wake-commands"
                data-testid="avatar-wake-rules-section"
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2 px-0.5">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-[13px] font-semibold tracking-[-.01em] text-zinc-900">
                        {L('唤醒规则配置', 'Wake Rules')}
                      </h3>
                      <SettingsStatusPill tone={enabledWakeCommands.length > 0 ? 'ok' : 'warn'} size="xs">
                        {L(`${enabledWakeCommands.length} / ${wakeCommands.length} 条启用`, `${enabledWakeCommands.length} / ${wakeCommands.length} active`)}
                      </SettingsStatusPill>
                    </div>
                    <p className="mt-0.5 text-[11.5px] leading-4 text-zinc-500">
                      {L('自由新增、编辑或删除唤醒规则 Tab（如 /ai、@我、/ask、/code）；每条规则各自独立保存完整配置，最长前缀优先匹配。', 'Freely add, edit, or delete wake rule tabs (e.g. /ai, @Me, /ask, /code). Each tab holds its own concrete settings; longest prefix wins.')}
                    </p>
                  </div>
                </div>

                {/* 动态 Tab 栏 + 「+ 新增规则」入口 */}
                <div
                  data-testid="avatar-wake-command-tabs"
                  className="rounded-xl border border-zinc-200/80 bg-zinc-50/70 p-2 sm:p-2.5"
                >
                  <div
                    role="tablist"
                    aria-label={L('唤醒规则标签栏', 'Wake rule tabs')}
                    className="flex flex-wrap items-center gap-1.5"
                  >
                    {wakeCommands.map(cmd => {
                      const active = activeWakeCommand?.id === cmd.id;
                      const tabLabel = formatWakeCommandTabLabel(cmd, locale);
                      const isRuleDirty = baselineSnapshot !== null && baselineWakeMap[cmd.id] !== JSON.stringify(cmd);
                      const hasError = Boolean(wakeValidation.errorsById[cmd.id]);
                      return (
                        <button
                          key={cmd.id}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          data-testid={`wake-command-tab-${cmd.id}`}
                          onClick={() => {
                            setActiveWakeTabId(cmd.id);
                            setCreateRuleOpen(false);
                          }}
                          className={`inline-flex min-h-[38px] max-w-full items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium transition-colors sm:min-h-0 sm:h-8 ${
                            active
                              ? 'bg-white text-zinc-900 shadow-[0_1px_2px_rgba(24,24,27,.08)] ring-1 ring-zinc-200/90'
                              : 'bg-transparent text-zinc-600 hover:bg-white/70 hover:text-zinc-900'
                          }`}
                        >
                          <span
                            aria-hidden="true"
                            className={`h-1.5 w-1.5 shrink-0 rounded-full ${cmd.enabled ? 'bg-emerald-500' : 'bg-zinc-300'}`}
                          />
                          <span className={`max-w-[160px] truncate ${cmd.kind === 'prefix' && !cmd.label ? 'font-mono' : ''}`}>
                            {tabLabel}
                          </span>
                          {cmd.kind === 'prefix' && cmd.label?.trim() && (
                            <span className="hidden rounded bg-zinc-100 px-1 py-px font-mono text-[10px] text-zinc-500 sm:inline">
                              {cmd.token.trim()}
                            </span>
                          )}
                          {!cmd.enabled && (
                            <span className="rounded-full bg-zinc-200/80 px-1.5 py-px text-[10px] font-medium text-zinc-500">
                              {L('停用', 'Off')}
                            </span>
                          )}
                          {hasError && (
                            <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-red-500"/>
                          )}
                          {!hasError && isRuleDirty && (
                            <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500"/>
                          )}
                        </button>
                      );
                    })}

                    <button
                      type="button"
                      data-testid="wake-command-add-btn"
                      disabled={wakeCommands.length >= MAX_WAKE_COMMANDS}
                      onClick={() => {
                        if (createRuleOpen) setCreateRuleOpen(false);
                        else openCreateRulePanel('prefix');
                      }}
                      className={`ui-press inline-flex min-h-[38px] items-center gap-1 rounded-lg border px-2.5 py-1.5 text-[12px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 sm:min-h-0 sm:h-8 ${
                        createRuleOpen
                          ? 'border-zinc-900 bg-zinc-900 text-white'
                          : 'border-dashed border-zinc-300 bg-white text-zinc-700 hover:border-zinc-400 hover:bg-zinc-50 hover:text-zinc-950'
                      }`}
                    >
                      <Plus size={13}/>
                      <span>{L('新增规则', 'Add Rule')}</span>
                    </button>
                  </div>

                  {/* 内联新建规则面板（零原生 prompt） */}
                  {createRuleOpen && (
                    <div
                      data-testid="wake-command-create-panel"
                      className="mt-2.5 rounded-xl border border-zinc-200 bg-white p-3.5 shadow-[0_2px_10px_rgba(24,24,27,.05)]"
                      onKeyDown={event => {
                        if (event.key === 'Escape') {
                          event.preventDefault();
                          setCreateRuleOpen(false);
                        } else if (event.key === 'Enter' && newRuleValidation.ok) {
                          event.preventDefault();
                          handleCreateRule();
                        }
                      }}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5">
                          <Terminal size={13} className="text-accent"/>
                          <span className="text-[12.5px] font-semibold text-zinc-900">
                            {L('新增唤醒规则', 'Add Wake Rule')}
                          </span>
                        </div>
                        <button
                          type="button"
                          aria-label={L('关闭新建面板', 'Close add rule panel')}
                          onClick={() => setCreateRuleOpen(false)}
                          className="grid h-7 w-7 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700"
                        >
                          <X size={13}/>
                        </button>
                      </div>

                      <div className="mt-3 space-y-3">
                        {/* 规则类型：无 @我 时可二选一，已有 @我 时提示上限 */}
                        {!hasMentionRule ? (
                          <div>
                            <span className={field}>{L('触发类型', 'Trigger Type')}</span>
                            <div className="mt-1.5 sm:max-w-sm">
                              <SlidingSegmented<LarkAvatarWakeCommandKind>
                                ariaLabel={L('新建唤醒规则类型', 'New wake rule type')}
                                size="sm"
                                className="w-full"
                                itemClassName="px-2.5"
                                value={newRuleKind}
                                onChange={setNewRuleKind}
                                options={[
                                  { value: 'prefix', label: L('前缀指令（如 /ask）', 'Prefix (e.g. /ask)') },
                                  { value: 'mention', label: L('@我（提及自己）', '@Me (Mention)') }
                                ]}
                              />
                            </div>
                          </div>
                        ) : (
                          <p className="text-[11px] text-zinc-400">
                            {L('当前已配置「@我」规则（最多 1 条），以下将新增自定义前缀规则。', 'An "@Me" rule already exists (max 1); creating a new prefix rule below.')}
                          </p>
                        )}

                        <div className="grid gap-3 sm:grid-cols-2">
                          {newRuleKind === 'prefix' && (
                            <div data-validation-field="wake-new-token">
                              <label className="flex flex-col">
                                <span className={field}>
                                  {L('触发前缀', 'Trigger Prefix')}
                                  <RequiredMark />
                                </span>
                                <input
                                  data-testid="wake-command-new-token-input"
                                  aria-required="true"
                                  aria-invalid={!newRuleValidation.ok}
                                  className={`${input} font-mono ${!newRuleValidation.ok ? 'border-red-400 focus:border-red-500 ring-2 ring-red-500/15' : ''}`}
                                  value={newRuleToken}
                                  maxLength={MAX_WAKE_PREFIX_LENGTH}
                                  placeholder="/ask"
                                  onChange={event => setNewRuleToken(event.target.value)}
                                />
                              </label>
                              {unusedPrefixPresets.length > 0 && (
                                <div className="mt-1.5 flex flex-wrap items-center gap-1">
                                  <span className="text-[10.5px] text-zinc-400">{L('快捷：', 'Quick:')}</span>
                                  {unusedPrefixPresets.map(preset => (
                                    <button
                                      key={preset}
                                      type="button"
                                      data-testid={`wake-new-preset-${preset.replace(/[^a-zA-Z0-9_-]/g, '')}`}
                                      onClick={() => setNewRuleToken(preset)}
                                      className={`rounded-md px-1.5 py-0.5 font-mono text-[11px] transition-colors ${
                                        newRuleToken.trim() === preset
                                          ? 'bg-zinc-900 text-white'
                                          : 'bg-zinc-100 text-zinc-600 hover:bg-zinc-200 hover:text-zinc-900'
                                      }`}
                                    >
                                      {preset}
                                    </button>
                                  ))}
                                </div>
                              )}
                              {!newRuleValidation.ok && (
                                <InlineFieldError message={newRuleValidation.error} testId="wake-command-new-token-error"/>
                              )}
                            </div>
                          )}

                          <label className="flex flex-col">
                            <span className={field}>{L('规则名称（可选）', 'Rule Name (Optional)')}</span>
                            <input
                              data-testid="wake-command-new-label-input"
                              className={input}
                              value={newRuleLabel}
                              maxLength={MAX_WAKE_LABEL_LENGTH}
                              placeholder={newRuleKind === 'mention' ? L('例如：轻问答', 'e.g. Quick Reply') : L('例如：代码评审', 'e.g. Code Review')}
                              onChange={event => setNewRuleLabel(event.target.value)}
                            />
                          </label>
                        </div>

                        {activeWakeCommand && (
                          <div>
                            <span className={field}>{L('初始配置来源', 'Initial Configuration')}</span>
                            <div className="mt-1.5 sm:max-w-md">
                              <SlidingSegmented<'preset' | 'clone'>
                                ariaLabel={L('初始配置来源', 'Initial configuration source')}
                                size="sm"
                                className="w-full"
                                itemClassName="px-2.5"
                                value={newRuleSource}
                                onChange={setNewRuleSource}
                                options={[
                                  { value: 'preset', label: L('使用默认预设', 'Default Preset') },
                                  {
                                    value: 'clone',
                                    label: L(
                                      `复制「${formatWakeCommandTabLabel(activeWakeCommand, locale)}」`,
                                      `Copy "${formatWakeCommandTabLabel(activeWakeCommand, locale)}"`
                                    )
                                  }
                                ]}
                              />
                            </div>
                          </div>
                        )}

                        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-zinc-100 pt-2.5">
                          <Button
                            size="small"
                            data-testid="wake-command-create-cancel-btn"
                            onClick={() => setCreateRuleOpen(false)}
                          >
                            {L('取消', 'Cancel')}
                          </Button>
                          <Button
                            size="small"
                            type="primary"
                            data-testid="wake-command-create-confirm-btn"
                            onClick={handleCreateRule}
                            className="!bg-zinc-900"
                          >
                            {L('创建规则', 'Create Rule')}
                          </Button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                {/* 当前激活的唤醒规则编辑器，或无规则空态 */}
                {activeWakeCommand ? (
                  <LarkAvatarWakeCommandEditor
                    command={activeWakeCommand}
                    onChange={handleUpdateWakeCommand}
                    onDelete={() => handleDeleteWakeCommand(activeWakeCommand.id)}
                    isLastRule={wakeCommands.length === 1}
                    agents={agents.data}
                    capabilities={capabilities.data}
                    hasMainSession={hasMainSession}
                    companionName={companion.name}
                    accountName={status.data?.account?.name}
                    onAdoptMain={triggerAdoptMain}
                    tokenError={wakeValidation.errorsById[activeWakeCommand.id]}
                    locale={locale}
                  />
                ) : (
                  <div data-testid="wake-commands-empty-state">
                    <SettingsEmptyOrErrorCard
                      kind="empty"
                      title={L('尚未配置任何唤醒规则', 'No wake rules configured')}
                      description={L(
                        '目前不会响应任何前缀或 @自己 触发；可随时添加自定义前缀规则（如 /ai、/ask）或 @我 规则。',
                        'No prefix or @self messages will trigger the Avatar right now. Add a prefix rule (e.g. /ai, /ask) or an @Me rule anytime.'
                      )}
                      actionLabel={L('新增前缀规则', 'Add Prefix Rule')}
                      onAction={() => openCreateRulePanel('prefix')}
                      secondaryActionLabel={L('添加 @我 规则', 'Add @Me Rule')}
                      onSecondaryAction={() => {
                        const created = createWakeCommandRule({
                          kind: 'mention',
                          existingCommands: wakeCommands,
                          fallbackAgentId: defaultAgentForNewRule,
                          fallbackWorkspace: defaultWorkspaceForAgent(defaultAgentForNewRule)
                        });
                        setWakeCommands(prev => [...prev, created]);
                        setActiveWakeTabId(created.id);
                        setSavedNotice(undefined);
                      }}
                    />
                  </div>
                )}
              </section>

              {/* =================================================================
                  区块 3：维护、记录留存与相关入口（低频运维与跨页导航收口在底部）
                 ================================================================= */}
              <section className="space-y-3 pt-1" data-testid="avatar-maintenance-section">
                <div className="px-0.5">
                  <h3 className="text-[13px] font-semibold tracking-[-.01em] text-zinc-900">
                    {L('维护与相关入口', 'Maintenance & Related Entries')}
                  </h3>
                  <p className="mt-0.5 text-[11.5px] leading-4 text-zinc-500">
                    {L('管理本地消息记录留存与清理，或前往「飞书机器人」配置表情触发任务。', 'Manage local message retention cleanup, or open Lark Bots for Emoji Trigger rules.')}
                  </p>
                </div>

                {/* 消息记录留存与清理（折叠区） */}
                <SettingsDisclosureSection
                  groupId="avatar-runtime-advanced"
                  fieldId="avatar-inbox-retention"
                  icon={Database}
                  title={L('消息记录保留与清理', 'Message Retention & Cleanup')}
                  description={L('设置本地展示消息留存上限与清理提醒阈值；清理仅删展示记录，不会重复触发已处理消息。', 'Configure local message display retention limits and cleanup warning thresholds.')}
                  open={retentionAdvOpen}
                  onOpenChange={setRetentionAdvOpen}
                  customizedCount={retentionAdvCustomized}
                  summaryChips={[
                    L(`当前 ${currentInboxCount} 条`, `Current ${currentInboxCount}`),
                    L(`保留 ${formatRetentionSummary(savedInboxMaxItems, locale)}`, `Keep ${formatRetentionSummary(savedInboxMaxItems, locale)}`)
                  ]}
                >
                  <div ref={retentionSectionRef} data-testid="lark-avatar-retention-section" className="space-y-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded-full bg-zinc-200/70 px-2 py-0.5 text-[10px] text-zinc-600">{L(`当前 ${currentInboxCount} 条`, `Current ${currentInboxCount}`)}</span>
                      {savedCleanupWarnThreshold > 0 && currentInboxCount > savedCleanupWarnThreshold && (
                        <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-medium text-amber-800">{L("已超提醒阈值", "Over threshold")}</span>
                      )}
                    </div>
                    <div className="grid gap-4 sm:grid-cols-2">
                      <label className="flex flex-col" data-validation-field="avatar-inbox-max-items">
                        <span className={field}>{L("记录保留上限（条，0 表示不限制）", "Retention Limit (0 = unlimited)")}</span>
                        <input
                          data-testid="inbox-max-items-input"
                          aria-invalid={!parsedInboxMaxItems.ok}
                          className={`${input} tabular-nums ${!parsedInboxMaxItems.ok ? 'border-red-400 focus:border-red-500 ring-2 ring-red-500/15' : ''}`}
                          type="number"
                          inputMode="numeric"
                          min={0}
                          max={MAX_CONFIGURABLE_INBOX_ITEMS}
                          step={1}
                          value={inboxMaxItemsInput}
                          onChange={event => setInboxMaxItemsInput(event.target.value)}
                        />
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {([['60', L("60 条", "60")], ['200', L("200 条", "200")], ['500', L("500 条", "500")], ['0', L("不限制 (0)", "Unlimited (0)")]] as const).map(([val, label]) => (
                            <button
                              key={val}
                              type="button"
                              onClick={() => setInboxMaxItemsInput(val)}
                              className={`inline-flex h-10 items-center rounded-lg px-3 text-[12px] font-medium transition-colors sm:h-6 sm:rounded-md sm:px-2 sm:text-[11px] ${inboxMaxItemsInput.trim() === val ? 'bg-zinc-900 text-white' : 'bg-white text-zinc-600 ring-1 ring-zinc-200 hover:bg-zinc-100 hover:text-zinc-900'}`}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                        {!parsedInboxMaxItems.ok
                          ? <InlineFieldError message={parsedInboxMaxItems.error} testId="inbox-max-items-error"/>
                          : <p className="mt-1.5 text-[11px] leading-4 text-zinc-400">{L("推荐 60 条；设为 0 表示不限制。调小非零上限保存后会立即裁剪超出的最旧记录。", "Recommended 60; set to 0 for unlimited. Lowering trims oldest records on save.")}</p>}
                      </label>
                      <label className="flex flex-col" data-validation-field="avatar-inbox-cleanup-threshold">
                        <span className={field}>{L("超过多少条时打开提醒清理", "Warn to Clean Up Above")}</span>
                        <input
                          ref={thresholdInputRef}
                          data-testid="inbox-cleanup-threshold-input"
                          aria-invalid={!parsedCleanupThreshold.ok}
                          className={`${input} tabular-nums ${!parsedCleanupThreshold.ok ? 'border-red-400 focus:border-red-500 ring-2 ring-red-500/15' : ''}`}
                          type="number"
                          inputMode="numeric"
                          min={0}
                          max={MAX_CONFIGURABLE_INBOX_ITEMS}
                          step={1}
                          value={inboxCleanupWarnThresholdInput}
                          onChange={event => setInboxCleanupWarnThresholdInput(event.target.value)}
                        />
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {([['100', L("100 条", "100")], ['200', L("200 条", "200")], ['500', L("500 条", "500")], ['0', L("关闭提醒 (0)", "Off (0)")]] as const).map(([val, label]) => (
                            <button
                              key={val}
                              type="button"
                              onClick={() => setInboxCleanupWarnThresholdInput(val)}
                              className={`inline-flex h-10 items-center rounded-lg px-3 text-[12px] font-medium transition-colors sm:h-6 sm:rounded-md sm:px-2 sm:text-[11px] ${inboxCleanupWarnThresholdInput.trim() === val ? 'bg-zinc-900 text-white' : 'bg-white text-zinc-600 ring-1 ring-zinc-200 hover:bg-zinc-100 hover:text-zinc-900'}`}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                        {!parsedCleanupThreshold.ok
                          ? <InlineFieldError message={parsedCleanupThreshold.error} testId="inbox-cleanup-threshold-error"/>
                          : <p className="mt-1.5 text-[11px] leading-4 text-zinc-400">{L("推荐 200 条；设为 0 关闭打开面板时的清理提醒。", "Recommended 200; set to 0 to disable cleanup warning.")}</p>}
                      </label>
                    </div>
                    <div className="rounded-xl border border-zinc-200 bg-white px-3.5 py-2.5">
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                        <p className="text-[11.5px] font-medium text-zinc-700">
                          {L(`当前本地共 ${currentInboxCount} 条记录 · ${formatRetentionSummary(savedInboxMaxItems, locale)}`, `Stored locally: ${currentInboxCount} messages · ${formatRetentionSummary(savedInboxMaxItems, locale)}`)}
                        </p>
                        {!settingsCleanupConfirm ? (
                          <div className="flex shrink-0 flex-wrap items-center gap-2">
                            {quickKeepLatest > 0 && (
                              <Button size="small" disabled={cleanupInbox.isPending} onClick={() => setSettingsCleanupConfirm({ keepLatest: quickKeepLatest })}>
                                {L(`保留最近 ${quickKeepLatest} 条`, `Keep latest ${quickKeepLatest}`)}
                              </Button>
                            )}
                            <Button size="small" danger icon={<Trash2 size={12}/>} disabled={currentInboxCount === 0 || cleanupInbox.isPending} onClick={() => setSettingsCleanupConfirm({ keepLatest: 0 })}>
                              {L("清空消息记录", "Clear History")}
                            </Button>
                          </div>
                        ) : (
                          <div className="flex shrink-0 flex-wrap items-center gap-2">
                            <span className="text-[11px] font-medium text-amber-800">
                              {settingsCleanupConfirm.keepLatest === 0
                                ? L(`确认清空全部 ${currentInboxCount} 条？`, `Clear all ${currentInboxCount} messages?`)
                                : L(`确认删除更早的 ${Math.max(0, currentInboxCount - settingsCleanupConfirm.keepLatest)} 条？`, `Delete ${Math.max(0, currentInboxCount - settingsCleanupConfirm.keepLatest)} older message(s)?`)}
                            </span>
                            <Button size="small" type="primary" danger={settingsCleanupConfirm.keepLatest === 0} loading={cleanupInbox.isPending} onClick={() => cleanupInbox.mutate(settingsCleanupConfirm.keepLatest)} className={settingsCleanupConfirm.keepLatest === 0 ? '' : '!rounded-lg !bg-zinc-900'}>
                              {L("确认清理", "Confirm Clean")}
                            </Button>
                            <Button size="small" disabled={cleanupInbox.isPending} onClick={() => setSettingsCleanupConfirm(null)}>
                              {L("取消", "Cancel")}
                            </Button>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                </SettingsDisclosureSection>

                {/* 表情触发已归位至「飞书机器人 › 表情触发」只读跳转 */}
                <SettingsCard variant="subtle" padding="sm" data-testid="avatar-reaction-moved-card">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="inline-flex shrink-0 items-center justify-center text-accent" aria-hidden="true">
                          <Sparkles size={15}/>
                        </span>
                        <h4 className="text-[13px] font-semibold text-zinc-900">
                          {L("表情触发任务已归位至「飞书机器人」", "Emoji Trigger Moved to Lark Bots")}
                        </h4>
                        <SettingsStatusPill tone={savedReactionEnabled ? 'ok' : 'neutral'} dot={savedReactionEnabled} size="xs">
                          {savedReactionEnabled
                            ? L(`已开启${savedReactionEmoji ? ` · ${savedReactionEmoji}` : ''}`, `Enabled${savedReactionEmoji ? ` · ${savedReactionEmoji}` : ''}`)
                            : L("未开启", "Off")}
                        </SettingsStatusPill>
                      </div>
                      <p className="mt-1 text-[11.5px] leading-5 text-zinc-500">
                        {L(
                          "表情触发已改为每个飞书机器人独立配置（并支持在飞书内发 /reaction 快捷调整），监听链路与事件诊断也拆分为独立面板。",
                          "Emoji Trigger is now configured per Lark Bot (also editable inside Lark via /reaction), with a dedicated Listener Pipeline panel."
                        )}
                      </p>
                      {savedReactionEnabled && (
                        <p className="mt-1 text-[11px] text-zinc-400">
                          {savedReactionBoundNames.length > 0
                            ? L(`已开启机器人：${savedReactionBoundNames.join(' / ')}`, `Active bot(s): ${savedReactionBoundNames.join(' / ')}`)
                            : L("已开启（按机器人独立生效）", "Enabled (per-bot rules)")}
                        </p>
                      )}
                    </div>
                    {inSettingsCenter && (
                      <button
                        type="button"
                        data-testid="avatar-jump-lark-reaction-btn"
                        onClick={() => navigateDeep({ category: 'lark', subTab: 'reaction-trigger', fieldAnchor: 'reaction-trigger-enabled' })}
                        className="ui-press inline-flex min-h-[44px] shrink-0 items-center justify-center gap-1 rounded-xl border border-zinc-200 bg-white px-3.5 text-[12.5px] font-medium text-zinc-800 shadow-[0_1px_1px_rgba(24,24,27,.04)] transition-colors hover:bg-zinc-50 hover:text-zinc-950 sm:min-h-0 sm:h-8 sm:rounded-lg sm:px-3 sm:text-[12px]"
                      >
                        <span>{L("去飞书机器人配置", "Open in Lark Bots")}</span>
                        <ChevronRight size={13}/>
                      </button>
                    )}
                  </div>
                </SettingsCard>
              </section>

              <SettingsCard variant="warning" padding="sm" className="flex items-start gap-2.5">
                <CircleAlert size={15} className="mt-0.5 shrink-0 text-amber-600"/>
                <div><h4 className="text-[12px] font-semibold text-amber-900">{L("使用风险", "Risk Notice")}</h4><p className="mt-0.5 text-[11px] leading-5 text-amber-800">{L("替身以你的飞书身份读取和发送消息，Agent 输出会直接发出。请只监听可信会话，并确认 Agent 的权限边界。", "AI Avatar reads and sends messages as you. Monitor trusted chats only and review Agent permissions.")}</p></div>
              </SettingsCard>

              <SettingsDirtyBar
                dirty={dirty}
                saving={saveConfig.isPending}
                saveDisabled={Boolean(saveValidationError)}
                disabledReason={saveValidationError}
                disabledAction={
                  saveValidationError
                    ? {
                        label: !retentionInputError && firstInvalidWakeId && firstInvalidWakeId !== activeWakeCommand?.id
                          ? L('前往修正错误规则', 'Jump to invalid rule')
                          : L('定位错误项', 'Locate field'),
                        onClick: handleLocateInvalidSave
                      }
                    : undefined
                }
                savedMessage={savedNotice}
                errorMessage={saveConfig.error ? errorText(saveConfig.error) : undefined}
                saveLabel={L("保存配置", "Save Settings")}
                onInvalidSave={handleLocateInvalidSave}
                onSave={() => saveConfig.mutate()}
                onDiscard={handleDiscard}
              />
            </div>
          </div>
        </div>
      )}
      {typeof document !== 'undefined' ? createPortal(toast.toast, document.body) : null}
    </div>
  );
}
