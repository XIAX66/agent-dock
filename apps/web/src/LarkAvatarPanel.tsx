import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button, Switch } from 'antd';
import { QRCodeSVG } from 'qrcode.react';
import {
  AlertTriangle, ArrowLeft, Bot, Check, CheckCircle2, ChevronRight, CircleAlert, Cpu, Database, FolderOpen, Hash, LoaderCircle, MessageCircle,
  Pause, Play, RefreshCw, Search, Send, Settings2, SlidersHorizontal, Sparkles, Trash2, Users, Wifi, X
} from 'lucide-react';
import type { Locale } from '@agent-dock/agent-dock-shared';
import { CompactSelect } from './CompactSelect';
import { ModelSelect } from './ModelSelect';
import { AiFieldHeader, AiTextAssistControl, AiUndoCapsule, useAiFlash } from './AiTextAssist';
import { agentModelsQueryKey, loadAgentModels, readCachedAgentModels } from './model-cache';
import { SuggestedValueInput } from './SuggestedValueInput';
import { SlidingSegmented } from './ui-controls';
import { useToast } from './Toast';
import { useCompanion } from './companion/useCompanion';
import {
  DEFAULT_LARK_AVATAR_REPLY_FORWARD_MODE,
  buildLarkAvatarAgentOptions,
  countWakeCommandOverrides,
  defaultBuiltinWakeCommands,
  describeLarkAvatarReplyForwardMode,
  extractBuiltinWakeCommands,
  formatWakeCommandTabLabel,
  getLarkAvatarReplyForwardOptions,
  getLarkAvatarReplyForwardSummary,
  mergeWakeCommandsForSave,
  normalizeLarkAvatarReactionBotAppIds,
  normalizeLarkAvatarReplyForwardMode,
  resolveFallbackAgentId,
  resolveSaveAgentId,
  validateWakeCommandPrefixToken,
  type LarkAvatarSettingsSubTab,
  type LarkAvatarWakeGlobalDefaults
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
import { describeLarkAvatarConnection } from './lark-avatar-status';
import { withSavedOption } from './lark-config-form';
import {
  api,
  type LarkAvatarConfigRecord,
  type LarkAvatarChatSummary,
  type LarkAvatarDraft,
  type LarkAvatarInboxItem,
  type LarkAvatarLoginSnapshot,
  type LarkAvatarRegion,
  type LarkAvatarReplyForwardMode,
  type LarkAvatarStatus,
  type LarkAvatarWakeCommand
} from './api';
import { bi, useBi, useLocale } from './i18n';
import { useSettingsDeepLink, useSettingsDirtyGuard } from './settings/settings-context';
import {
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
  const [tab, setTab] = useState<Tab>('overview');
  const [settingsSubTab, setSettingsSubTab] = useState<LarkAvatarSettingsSubTab>('general');
  const [mobileChatView, setMobileChatView] = useState<'list' | 'detail'>('list');
  const [showConnect, setShowConnect] = useState(false);
  const [region, setRegion] = useState<LarkAvatarRegion>('feishu');
  const [cookie, setCookie] = useState('');
  const [triggerPrefix, setTriggerPrefix] = useState('/ai');
  const [prefixAiCmd, setPrefixAiCmd] = useState<LarkAvatarWakeCommand>(() => defaultBuiltinWakeCommands('/ai').prefixAi);
  const [mentionSelfCmd, setMentionSelfCmd] = useState<LarkAvatarWakeCommand>(() => defaultBuiltinWakeCommands('/ai').mentionSelf);
  const [customWakeCommands, setCustomWakeCommands] = useState<LarkAvatarWakeCommand[]>([]);
  const [contextMessages, setContextMessages] = useState(10);
  const [contextScope, setContextScope] = useState<'anchor' | 'chat'>('anchor');
  const [replyInTopic, setReplyInTopic] = useState(true);
  const [replyMode, setReplyMode] = useState<'direct' | 'quote' | 'thread'>('direct');
  const [replyForwardMode, setReplyForwardMode] = useState<LarkAvatarReplyForwardMode>(DEFAULT_LARK_AVATAR_REPLY_FORWARD_MODE);
  const [emojiReactions, setEmojiReactions] = useState(false);
  const [messageRoute, setMessageRoute] = useState<'avatar' | 'main'>('avatar');
  const [replySignature, setReplySignature] = useState('');
  const [agentTimeoutSeconds, setAgentTimeoutSeconds] = useState(7_200);
  const [listenMode, setListenMode] = useState<'all' | 'selected'>('all');
  const [listenChats, setListenChats] = useState<string[]>([]);
  const [manualChatIds, setManualChatIds] = useState('');
  const [chatSearch, setChatSearch] = useState('');
  const [inboxMaxItemsInput, setInboxMaxItemsInput] = useState(String(DEFAULT_INBOX_MAX_ITEMS));
  const [inboxCleanupWarnThresholdInput, setInboxCleanupWarnThresholdInput] = useState(String(DEFAULT_INBOX_CLEANUP_WARN_THRESHOLD));
  const [cleanupReminderDismissed, setCleanupReminderDismissed] = useState(false);
  const [bannerCleanupConfirmOpen, setBannerCleanupConfirmOpen] = useState(false);
  const [settingsCleanupConfirm, setSettingsCleanupConfirm] = useState<{ keepLatest: number } | null>(null);
  const [agentId, setAgentId] = useState('');
  const [model, setModel] = useState('');
  const [reasoningEffort, setReasoningEffort] = useState('');
  const [workspace, setWorkspace] = useState('');
  const [selectedKey, setSelectedKey] = useState<string>();
  const [search, setSearch] = useState('');
  const [composer, setComposer] = useState('');
  const [composerSendEpoch, setComposerSendEpoch] = useState(0);
  const [composerUndo, setComposerUndo] = useState<{ canUndo: boolean; undoDepth: number; lastLabel?: string; undoing: boolean; undo: () => void; clearUndo: () => void }>();
  const composerFlash = useAiFlash();
  const signatureFlash = useAiFlash();
  const [draftBodies, setDraftBodies] = useState<Record<string, string>>({});
  const toast = useToast();
  const messagesRef = useRef<HTMLDivElement>(null);
  const retentionSectionRef = useRef<HTMLDivElement>(null);
  const thresholdInputRef = useRef<HTMLInputElement>(null);
  const autoOpened = useRef(false);

  // 控制折叠区展开态（便于内部定位与深链展开）
  const [replyAdvOpen, setReplyAdvOpen] = useState(false);
  const [runtimeAdvOpen, setRuntimeAdvOpen] = useState(false);

  // BUG-02：脏状态快照与远端更新提示
  const [baselineSnapshot, setBaselineSnapshot] = useState<string | null>(null);
  const [baselineSubSnapshots, setBaselineSubSnapshots] = useState<{
    general: string;
    prefixAi: string;
    mentionSelf: string;
  } | null>(null);
  const [remoteConfigStale, setRemoteConfigStale] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string>();
  const forceNextHydrateRef = useRef(false);
  const wasShowingConnectRef = useRef(false);
  const dirtyRef = useRef(false);

  const models = useQuery({
    queryKey: agentModelsQueryKey(agentId, model || undefined),
    queryFn: () => loadAgentModels(agentId, model || undefined),
    enabled: Boolean(agentId),
    initialData: () => readCachedAgentModels(agentId, model || undefined),
    initialDataUpdatedAt: 0,
    refetchOnMount: 'always',
    staleTime: 5 * 60_000
  });
  const availableChats = useQuery({
    queryKey: ['lark-avatar-chats'],
    queryFn: api.larkAvatarChats,
    enabled: sessionReady && tab === 'settings',
    staleTime: 20_000,
    refetchOnMount: 'always'
  });

  const serializeConfigForm = useCallback((s: {
    region: LarkAvatarRegion;
    triggerPrefix: string;
    contextMessages: number;
    contextScope: 'anchor' | 'chat';
    replyInTopic: boolean;
    replyMode: 'direct' | 'quote' | 'thread';
    replyForwardMode: LarkAvatarReplyForwardMode;
    emojiReactions: boolean;
    messageRoute: 'avatar' | 'main';
    replySignature: string;
    agentTimeoutSeconds: number;
    listenMode: 'all' | 'selected';
    listenChatsKey: string;
    inboxMaxItemsInput: string;
    inboxCleanupWarnThresholdInput: string;
    agentId: string;
    model: string;
    reasoningEffort: string;
    workspace: string;
    prefixAiCmd: LarkAvatarWakeCommand;
    mentionSelfCmd: LarkAvatarWakeCommand;
  }) => JSON.stringify(s), []);

  const serializeGeneralSection = useCallback((s: {
    region: LarkAvatarRegion;
    contextMessages: number;
    contextScope: 'anchor' | 'chat';
    replyInTopic: boolean;
    replyMode: 'direct' | 'quote' | 'thread';
    replyForwardMode: LarkAvatarReplyForwardMode;
    emojiReactions: boolean;
    messageRoute: 'avatar' | 'main';
    replySignature: string;
    agentTimeoutSeconds: number;
    listenMode: 'all' | 'selected';
    listenChatsKey: string;
    inboxMaxItemsInput: string;
    inboxCleanupWarnThresholdInput: string;
    agentId: string;
    model: string;
    reasoningEffort: string;
    workspace: string;
  }) => JSON.stringify(s), []);

  const handlePrefixAiChange = useCallback((next: LarkAvatarWakeCommand) => {
    setPrefixAiCmd(next);
    setTriggerPrefix(next.token);
  }, []);

  const handleFlatTriggerPrefixChange = useCallback((nextToken: string) => {
    setTriggerPrefix(nextToken);
    setPrefixAiCmd(prev => ({ ...prev, token: nextToken }));
  }, []);

  const hydrateFromRemoteConfig = useCallback((record: LarkAvatarConfigRecord) => {
    const cfg = record.config;
    const nextReplyForwardMode = normalizeLarkAvatarReplyForwardMode(cfg.replyForwardMode);
    const nextMessageRoute: 'avatar' | 'main' = cfg.messageRoute === 'main' ? 'main' : 'avatar';
    const nextListenMode: 'all' | 'selected' = cfg.listenChats.length ? 'selected' : 'all';
    const nextManualChatIds = cfg.listenChats.join(', ');
    const nextInboxMax = String(cfg.inboxMaxItems ?? DEFAULT_INBOX_MAX_ITEMS);
    const nextWarnThreshold = String(cfg.inboxCleanupWarnThreshold ?? DEFAULT_INBOX_CLEANUP_WARN_THRESHOLD);
    const resolvedAgent = resolveFallbackAgentId({
      currentAgentId: '',
      savedAgentId: cfg.agentId,
      configPending: false,
      agents: agents.data
    }) || cfg.agentId;
    const extracted = extractBuiltinWakeCommands(cfg.wakeCommands, cfg.triggerPrefix);
    const nextTriggerPrefix = extracted.prefixAi.token;
    const nextListenChatsKey = nextListenMode === 'all' ? '' : splitList(nextManualChatIds).join(',');

    setRegion(cfg.region);
    setTriggerPrefix(nextTriggerPrefix);
    setPrefixAiCmd(extracted.prefixAi);
    setMentionSelfCmd(extracted.mentionSelf);
    setCustomWakeCommands(extracted.customCommands);
    setContextMessages(cfg.contextMessages);
    setContextScope(cfg.contextScope);
    setReplyInTopic(cfg.replyInTopic);
    setReplyMode(cfg.replyMode);
    setReplyForwardMode(nextReplyForwardMode);
    setEmojiReactions(cfg.emojiReactions);
    setMessageRoute(nextMessageRoute);
    setReplySignature(cfg.replySignature);
    setAgentTimeoutSeconds(cfg.agentTimeoutSeconds);
    setListenChats(cfg.listenChats);
    setManualChatIds(nextManualChatIds);
    setListenMode(nextListenMode);
    setInboxMaxItemsInput(nextInboxMax);
    setInboxCleanupWarnThresholdInput(nextWarnThreshold);
    setAgentId(resolvedAgent);
    setModel(cfg.model);
    setReasoningEffort(cfg.reasoningEffort);
    setWorkspace(cfg.workspace);
    setRemoteConfigStale(false);

    setBaselineSnapshot(serializeConfigForm({
      region: cfg.region,
      triggerPrefix: nextTriggerPrefix,
      contextMessages: cfg.contextMessages,
      contextScope: cfg.contextScope,
      replyInTopic: cfg.replyInTopic,
      replyMode: cfg.replyMode,
      replyForwardMode: nextReplyForwardMode,
      emojiReactions: cfg.emojiReactions,
      messageRoute: nextMessageRoute,
      replySignature: cfg.replySignature,
      agentTimeoutSeconds: cfg.agentTimeoutSeconds,
      listenMode: nextListenMode,
      listenChatsKey: nextListenChatsKey,
      inboxMaxItemsInput: nextInboxMax,
      inboxCleanupWarnThresholdInput: nextWarnThreshold,
      agentId: resolvedAgent,
      model: cfg.model,
      reasoningEffort: cfg.reasoningEffort,
      workspace: cfg.workspace,
      prefixAiCmd: extracted.prefixAi,
      mentionSelfCmd: extracted.mentionSelf
    }));
    setBaselineSubSnapshots({
      general: serializeGeneralSection({
        region: cfg.region,
        contextMessages: cfg.contextMessages,
        contextScope: cfg.contextScope,
        replyInTopic: cfg.replyInTopic,
        replyMode: cfg.replyMode,
        replyForwardMode: nextReplyForwardMode,
        emojiReactions: cfg.emojiReactions,
        messageRoute: nextMessageRoute,
        replySignature: cfg.replySignature,
        agentTimeoutSeconds: cfg.agentTimeoutSeconds,
        listenMode: nextListenMode,
        listenChatsKey: nextListenChatsKey,
        inboxMaxItemsInput: nextInboxMax,
        inboxCleanupWarnThresholdInput: nextWarnThreshold,
        agentId: resolvedAgent,
        model: cfg.model,
        reasoningEffort: cfg.reasoningEffort,
        workspace: cfg.workspace
      }),
      prefixAi: JSON.stringify(extracted.prefixAi),
      mentionSelf: JSON.stringify(extracted.mentionSelf)
    });
  }, [agents.data, serializeConfigForm, serializeGeneralSection]);

  const currentGeneralSnapshot = useMemo(
    () => serializeGeneralSection({
      region,
      contextMessages,
      contextScope,
      replyInTopic,
      replyMode,
      replyForwardMode,
      emojiReactions,
      messageRoute,
      replySignature,
      agentTimeoutSeconds,
      listenMode,
      listenChatsKey: listenMode === 'all' ? '' : splitList(manualChatIds).join(','),
      inboxMaxItemsInput,
      inboxCleanupWarnThresholdInput,
      agentId,
      model,
      reasoningEffort,
      workspace
    }),
    [
      serializeGeneralSection,
      region,
      contextMessages,
      contextScope,
      replyInTopic,
      replyMode,
      replyForwardMode,
      emojiReactions,
      messageRoute,
      replySignature,
      agentTimeoutSeconds,
      listenMode,
      manualChatIds,
      inboxMaxItemsInput,
      inboxCleanupWarnThresholdInput,
      agentId,
      model,
      reasoningEffort,
      workspace
    ]
  );

  const currentPrefixAiSnapshot = useMemo(() => JSON.stringify(prefixAiCmd), [prefixAiCmd]);
  const currentMentionSelfSnapshot = useMemo(() => JSON.stringify(mentionSelfCmd), [mentionSelfCmd]);

  const currentSnapshot = useMemo(
    () => serializeConfigForm({
      region,
      triggerPrefix,
      contextMessages,
      contextScope,
      replyInTopic,
      replyMode,
      replyForwardMode,
      emojiReactions,
      messageRoute,
      replySignature,
      agentTimeoutSeconds,
      listenMode,
      listenChatsKey: listenMode === 'all' ? '' : splitList(manualChatIds).join(','),
      inboxMaxItemsInput,
      inboxCleanupWarnThresholdInput,
      agentId,
      model,
      reasoningEffort,
      workspace,
      prefixAiCmd,
      mentionSelfCmd
    }),
    [
      serializeConfigForm,
      region,
      triggerPrefix,
      contextMessages,
      contextScope,
      replyInTopic,
      replyMode,
      replyForwardMode,
      emojiReactions,
      messageRoute,
      replySignature,
      agentTimeoutSeconds,
      listenMode,
      manualChatIds,
      inboxMaxItemsInput,
      inboxCleanupWarnThresholdInput,
      agentId,
      model,
      reasoningEffort,
      workspace,
      prefixAiCmd,
      mentionSelfCmd
    ]
  );

  const dirty = baselineSnapshot !== null && currentSnapshot !== baselineSnapshot;
  const generalDirty = baselineSubSnapshots !== null && currentGeneralSnapshot !== baselineSubSnapshots.general;
  const prefixAiDirty = baselineSubSnapshots !== null && currentPrefixAiSnapshot !== baselineSubSnapshots.prefixAi;
  const mentionSelfDirty = baselineSubSnapshots !== null && currentMentionSelfSnapshot !== baselineSubSnapshots.mentionSelf;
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

  useEffect(() => {
    const fallbackAgentId = resolveFallbackAgentId({
      currentAgentId: agentId,
      savedAgentId: config.data?.config.agentId,
      configPending: config.isPending,
      agents: agents.data
    });
    if (fallbackAgentId && fallbackAgentId !== agentId) {
      setAgentId(fallbackAgentId);
      // 若远端未存 agentId 导致首次回退填充，同步更新 baseline 避免误报脏状态
      if (!config.data?.config.agentId && !dirtyRef.current && config.data) {
        setBaselineSnapshot(prev => prev ? prev.replace('"agentId":""', `"agentId":${JSON.stringify(fallbackAgentId)}`) : prev);
        setBaselineSubSnapshots(prev => prev
          ? { ...prev, general: prev.general.replace('"agentId":""', `"agentId":${JSON.stringify(fallbackAgentId)}`) }
          : prev);
      }
    }
  }, [agentId, agents.data, config.data, config.isPending]);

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

  // 响应配置中心深链：自动切换 subTab（如 'settings'）及展开折叠区；旧表情触发深链自动重定向至飞书机器人域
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
    if (deepLink.fieldAnchor === 'avatar-trigger-prefix') {
      setSettingsSubTab('prefix-ai');
    } else if (deepLink.fieldAnchor === 'avatar-wake-commands') {
      setSettingsSubTab(deepLink.itemId === 'mention-self' ? 'mention-self' : deepLink.itemId === 'prefix-ai' ? 'prefix-ai' : 'general');
    } else if (deepLink.expandAdvancedGroup || deepLink.fieldAnchor) {
      setSettingsSubTab('general');
    }
    if (deepLink.expandAdvancedGroup === 'avatar-reply-advanced') setReplyAdvOpen(true);
    if (deepLink.expandAdvancedGroup === 'avatar-runtime-advanced') setRuntimeAdvOpen(true);
  }, [deepLink, inSettingsCenter, navigateDeep]);

  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ['lark-avatar-status'] });
    void qc.invalidateQueries({ queryKey: ['lark-avatar-config'] });
    void qc.invalidateQueries({ queryKey: ['lark-avatar-inbox'] });
    void qc.invalidateQueries({ queryKey: ['lark-avatar-drafts'] });
    void qc.invalidateQueries({ queryKey: ['lark-avatar-reaction-diagnostics'] });
  };

  const parsedInboxMaxItems = parseRetentionInput(inboxMaxItemsInput, L("记录保留上限", "Retention Limit"), L("0 表示不限制", "0 = unlimited"));
  const parsedCleanupThreshold = parseRetentionInput(inboxCleanupWarnThresholdInput, L("清理提醒阈值", "Cleanup Warning Threshold"), L("0 表示关闭提醒", "0 = disabled"));
  const parsedPrefixToken = validateWakeCommandPrefixToken(prefixAiCmd.token, customWakeCommands, locale);
  const retentionInputError = !parsedInboxMaxItems.ok
    ? parsedInboxMaxItems.error
    : !parsedCleanupThreshold.ok
      ? parsedCleanupThreshold.error
      : undefined;
  const prefixTokenError = !parsedPrefixToken.ok ? parsedPrefixToken.error : undefined;
  const saveValidationError = retentionInputError ?? prefixTokenError;

  const saveConfig = useMutation({
    mutationFn: () => {
      if (!parsedInboxMaxItems.ok) return Promise.reject(new Error(parsedInboxMaxItems.error));
      if (!parsedCleanupThreshold.ok) return Promise.reject(new Error(parsedCleanupThreshold.error));
      if (!parsedPrefixToken.ok) return Promise.reject(new Error(parsedPrefixToken.error));
      const mergedWakeCommands = mergeWakeCommandsForSave({
        prefixAi: { ...prefixAiCmd, token: parsedPrefixToken.value },
        mentionSelf: mentionSelfCmd,
        customCommands: customWakeCommands
      });
      return api.saveLarkAvatarConfig({
        region,
        triggerPrefix: parsedPrefixToken.value,
        contextMessages,
        contextScope,
        replyInTopic,
        replyMode,
        replyForwardMode,
        emojiReactions,
        messageRoute,
        replySignature,
        agentTimeoutSeconds,
        listenChats: listenMode === 'all' ? [] : splitList(manualChatIds),
        inboxMaxItems: parsedInboxMaxItems.value,
        inboxCleanupWarnThreshold: parsedCleanupThreshold.value,
        allowedSenders: [],
        agentId: resolveSaveAgentId(agentId, config.data?.config.agentId),
        model: model.trim(),
        reasoningEffort,
        workspace,
        wakeCommands: mergedWakeCommands
      });
    },
    onSuccess: () => {
      forceNextHydrateRef.current = true;
      setBaselineSnapshot(currentSnapshot);
      setBaselineSubSnapshots({
        general: currentGeneralSnapshot,
        prefixAi: currentPrefixAiSnapshot,
        mentionSelf: currentMentionSelfSnapshot
      });
      setRemoteConfigStale(false);
      setCleanupReminderDismissed(false);
      setBannerCleanupConfirmOpen(false);
      const msg = L("配置已保存，新规则已生效", "Settings saved and active");
      setSavedNotice(msg);
      toast.show(msg, 'info');
      invalidate();
    }
  });

  const handleSaveForGuard = useCallback(async () => {
    if (saveValidationError) return false;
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
  const pickWorkspace = useMutation({ mutationFn: api.selectDirectory, onSuccess: result => setWorkspace(result.path) });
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
    const activePrefix = prefixAiCmd.token.trim() || '/ai';
    if (prefixAiCmd.enabled && trimmed.startsWith(activePrefix)) return true;
    if (customWakeCommands.some(cmd => cmd.enabled && cmd.kind === 'prefix' && trimmed.startsWith(cmd.token.trim()))) return true;
    return mentionSelfCmd.enabled && item.payload?.atMe === true && item.senderId === status.data?.account?.userId;
  };
  const wakeGlobalDefaults = useMemo<LarkAvatarWakeGlobalDefaults>(() => ({
    triggerPrefix: prefixAiCmd.token.trim() || '/ai',
    agentId,
    model: model.trim(),
    reasoningEffort,
    workspace,
    agentTimeoutSeconds,
    contextMessages,
    contextScope,
    messageRoute,
    replyMode,
    replyInTopic,
    replyForwardMode,
    replySignature
  }), [
    prefixAiCmd.token,
    agentId,
    model,
    reasoningEffort,
    workspace,
    agentTimeoutSeconds,
    contextMessages,
    contextScope,
    messageRoute,
    replyMode,
    replyInTopic,
    replyForwardMode,
    replySignature
  ]);
  const prefixAiOverrideCount = useMemo(() => countWakeCommandOverrides(prefixAiCmd), [prefixAiCmd]);
  const mentionSelfOverrideCount = useMemo(() => countWakeCommandOverrides(mentionSelfCmd), [mentionSelfCmd]);
  const triggerCount = items.filter(isTriggerItem).length;
  const selectedAgent = agents.data?.find(agent => agent.id === agentId);
  const agentOptions = buildLarkAvatarAgentOptions(agents.data, agentId, locale);
  const reasoningOptions = [
    { value: '', label: models.data?.defaultReasoningEffort ? L(`Agent 默认（${models.data.defaultReasoningEffort}）`, `Agent Default (${models.data.defaultReasoningEffort})`) : L("Agent 默认强度", "Agent Default Effort") },
    ...withSavedOption(models.data?.reasoningEfforts ?? [], reasoningEffort, locale).map(option => ({ value: option.id, label: option.name }))
  ];

  // BUG-02：locale-aware 选项与摘要（英文模式零中文）
  const replyForwardOptions = useMemo(() => getLarkAvatarReplyForwardOptions(locale), [locale]);
  const replyForwardSummary = useMemo(() => getLarkAvatarReplyForwardSummary(locale), [locale]);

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
  const activeReplyForwardMeta = describeLarkAvatarReplyForwardMode(replyForwardMode, locale);
  const savedReplyForwardMeta = describeLarkAvatarReplyForwardMode(
    normalizeLarkAvatarReplyForwardMode(config.data?.config.replyForwardMode),
    locale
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
    setSettingsSubTab('general');
    window.requestAnimationFrame(() => {
      const el = document.querySelector(`[data-settings-field="${fieldAnchor}"]`);
      if (el instanceof HTMLElement) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });
  }, []);

  const openThresholdSettings = () => {
    setTab('settings');
    setSettingsSubTab('general');
    setRuntimeAdvOpen(true);
    setBannerCleanupConfirmOpen(false);
    window.requestAnimationFrame(() => {
      retentionSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      thresholdInputRef.current?.focus();
    });
  };

  const actionError = [saveConfig.error, cleanupInbox.error, disconnect.error, poll.error, reconnect.error, setListening.error, sendDraft.error, discardDraft.error, manualSend.error, importCookie.error, pickWorkspace.error].map(errorText).find(Boolean);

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
  const anyEnabledCommandRoutesToMain =
    (prefixAiCmd.enabled && (prefixAiCmd.messageRoute ?? messageRoute) === 'main')
    || (mentionSelfCmd.enabled && (mentionSelfCmd.messageRoute ?? messageRoute) === 'main')
    || customWakeCommands.some(cmd => cmd.enabled && (cmd.messageRoute ?? messageRoute) === 'main');
  const mainSessionMissing = (messageRoute === 'main' || anyEnabledCommandRoutesToMain) && !hasMainSession;

  const triggerAdoptMain = useCallback(() => {
    if (onAdopt) {
      onAdopt();
    } else {
      navigateDeep({ category: 'automation', section: 'assistant', fieldAnchor: 'assistant-main-session' });
    }
  }, [onAdopt, navigateDeep]);

  const pipelineSteps = useMemo(() => [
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
      value: messageRoute === 'main'
        ? L('汇入主会话', 'Main Session')
        : anyEnabledCommandRoutesToMain
          ? L('按指令分流（含主会话）', 'Per-Command (incl. Main)')
          : L('独立分身会话', 'Independent Avatar'),
      status: (mainSessionMissing ? 'blocker' : 'ok') as 'ok' | 'blocker',
      hint: mainSessionMissing
        ? L('尚未认领主会话 · 点击立即认领', 'No main session adopted · Click to adopt')
        : messageRoute === 'main'
          ? L(`复用主会话（${companion.name}）上下文`, `Reuses main session (${companion.name})`)
          : contextScope === 'anchor'
            ? L('按话题隔离维护上下文', 'Isolated context per thread')
            : L('整个会话共享上下文', 'Shared context per chat'),
      onClick: mainSessionMissing
        ? triggerAdoptMain
        : () => scrollToField('message-route')
    },
    {
      id: 'reply',
      role: 'reply' as const,
      label: L('谁来回', 'Reply Delivery'),
      value: activeReplyForwardMeta.label,
      status: 'ok' as const,
      hint: activeReplyForwardMeta.cardSummary,
      onClick: () => scrollToField('reply-forward-mode')
    }
  ], [
    L,
    listenMode,
    listenChats.length,
    connectionMeta.pipelineStatus,
    connectionMeta.pipelineHint,
    messageRoute,
    anyEnabledCommandRoutesToMain,
    mainSessionMissing,
    companion.name,
    contextScope,
    activeReplyForwardMeta.label,
    activeReplyForwardMeta.cardSummary,
    scrollToField,
    triggerAdoptMain
  ]);

  const replyAdvCustomized = (!replyInTopic ? 1 : 0)
    + (replyMode !== 'direct' ? 1 : 0)
    + (emojiReactions ? 1 : 0)
    + (replySignature.trim() ? 1 : 0)
    + (triggerPrefix !== '/ai' ? 1 : 0)
    + (contextMessages !== 10 ? 1 : 0);
  const runtimeAdvCustomized = (reasoningEffort ? 1 : 0)
    + (workspace.trim() ? 1 : 0)
    + (agentTimeoutSeconds !== 7200 ? 1 : 0)
    + (contextScope !== 'anchor' ? 1 : 0)
    + (inboxMaxItemsInput !== String(DEFAULT_INBOX_MAX_ITEMS) ? 1 : 0)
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
            {L(
              `在飞书聊天里发送「${triggerPrefix} 你的问题」或「@自己 你的问题」即可触发 Agent 轮次；默认携带最近 ${contextMessages} 条记录，转发策略为「${savedReplyForwardMeta.label}」（${savedReplyForwardMeta.shortHint}），可在「设置」中按指令分别定制模型、上下文与回复方式。同步状态：${connectionMeta.syncStatusLabel}。`,
              `Send "${triggerPrefix} your question" or "@yourself your question" in Lark to trigger an Agent turn. Defaults to ${contextMessages} context messages and "${savedReplyForwardMeta.label}" (${savedReplyForwardMeta.shortHint}); customize per command in Settings. Sync status: ${connectionMeta.syncStatusLabel}.`
            )}
          </div>
          <div className="grid grid-cols-2 gap-2.5 sm:gap-3 lg:grid-cols-4">
            <Stat label={L("收到消息", "Received")} value={currentInboxCount} hint={formatRetentionSummary(savedInboxMaxItems)}/>
            <Stat label={L("会话", "Chats")} value={conversations.length}/>
            <Stat label={L("AI 触发", "AI Triggers")} value={triggerCount} hint={L(`${triggerPrefix} 前缀 / @自己`, `${triggerPrefix} prefix / @you`)}/>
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

              {/* Issue #167：按唤醒指令分 Tab（通用 / 默认、/ai、@我） */}
              <div
                data-testid="avatar-wake-command-tabs"
                data-settings-field="avatar-wake-commands"
                className="rounded-xl border border-zinc-200/80 bg-zinc-50/70 p-2 sm:p-2.5"
              >
                <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5 px-1">
                  <span className="text-[11px] font-medium text-zinc-500">
                    {L('按唤醒指令配置（未覆盖项自动跟随「通用 / 默认」）', 'Configure by Wake Command (unset fields inherit General / Defaults)')}
                  </span>
                  {customWakeCommands.length > 0 && (
                    <span className="rounded-full border border-zinc-200 bg-white px-2 py-0.5 text-[10px] font-medium text-zinc-500">
                      {L(`另有 ${customWakeCommands.length} 条自定义指令（保存时保留）`, `${customWakeCommands.length} custom command(s) preserved on save`)}
                    </span>
                  )}
                </div>
                <div
                  role="tablist"
                  aria-label={L('唤醒指令配置分组', 'Wake command configuration tabs')}
                  className="grid grid-cols-3 gap-1 rounded-xl bg-zinc-100/90 p-1"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={settingsSubTab === 'general'}
                    data-testid="wake-command-tab-general"
                    onClick={() => setSettingsSubTab('general')}
                    className={`flex min-h-[40px] items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px] font-medium sm:min-h-0 sm:h-8 ${
                      settingsSubTab === 'general'
                        ? 'bg-white text-zinc-900 shadow-[0_1px_2px_rgba(24,24,27,.08)] ring-1 ring-zinc-200/80'
                        : 'text-zinc-500 hover:text-zinc-900'
                    }`}
                  >
                    <SlidersHorizontal size={12} className="hidden shrink-0 sm:inline"/>
                    <span className="truncate">{L('通用 / 默认', 'General')}</span>
                    {generalDirty && <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500"/>}
                  </button>

                  <button
                    type="button"
                    role="tab"
                    aria-selected={settingsSubTab === 'prefix-ai'}
                    data-testid="wake-command-tab-prefix-ai"
                    onClick={() => setSettingsSubTab('prefix-ai')}
                    className={`flex min-h-[40px] items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px] font-medium sm:min-h-0 sm:h-8 ${
                      settingsSubTab === 'prefix-ai'
                        ? 'bg-white text-zinc-900 shadow-[0_1px_2px_rgba(24,24,27,.08)] ring-1 ring-zinc-200/80'
                        : 'text-zinc-500 hover:text-zinc-900'
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${prefixAiCmd.enabled ? 'bg-emerald-500' : 'bg-zinc-300'}`}
                    />
                    <span className="truncate font-mono">{formatWakeCommandTabLabel(prefixAiCmd, locale)}</span>
                    {!prefixAiCmd.enabled ? (
                      <span className="hidden rounded-full bg-zinc-200/80 px-1.5 py-px text-[10px] font-medium text-zinc-500 sm:inline">
                        {L('停用', 'Off')}
                      </span>
                    ) : prefixAiOverrideCount > 0 ? (
                      <span className="rounded-full bg-accent-soft px-1.5 py-px text-[10px] font-semibold tabular-nums text-accent">
                        {prefixAiOverrideCount}
                      </span>
                    ) : null}
                    {prefixAiDirty && <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500"/>}
                  </button>

                  <button
                    type="button"
                    role="tab"
                    aria-selected={settingsSubTab === 'mention-self'}
                    data-testid="wake-command-tab-mention-self"
                    onClick={() => setSettingsSubTab('mention-self')}
                    className={`flex min-h-[40px] items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px] font-medium sm:min-h-0 sm:h-8 ${
                      settingsSubTab === 'mention-self'
                        ? 'bg-white text-zinc-900 shadow-[0_1px_2px_rgba(24,24,27,.08)] ring-1 ring-zinc-200/80'
                        : 'text-zinc-500 hover:text-zinc-900'
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${mentionSelfCmd.enabled ? 'bg-emerald-500' : 'bg-zinc-300'}`}
                    />
                    <span className="truncate">{formatWakeCommandTabLabel(mentionSelfCmd, locale)}</span>
                    {!mentionSelfCmd.enabled ? (
                      <span className="hidden rounded-full bg-zinc-200/80 px-1.5 py-px text-[10px] font-medium text-zinc-500 sm:inline">
                        {L('停用', 'Off')}
                      </span>
                    ) : mentionSelfOverrideCount > 0 ? (
                      <span className="rounded-full bg-accent-soft px-1.5 py-px text-[10px] font-semibold tabular-nums text-accent">
                        {mentionSelfOverrideCount}
                      </span>
                    ) : null}
                    {mentionSelfDirty && <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500"/>}
                  </button>
                </div>
              </div>

              {settingsSubTab === 'prefix-ai' && (
                <LarkAvatarWakeCommandEditor
                  command={prefixAiCmd}
                  onChange={handlePrefixAiChange}
                  defaults={wakeGlobalDefaults}
                  agents={agents.data}
                  capabilities={capabilities.data}
                  hasMainSession={hasMainSession}
                  companionName={companion.name}
                  accountName={status.data?.account?.name}
                  onAdoptMain={triggerAdoptMain}
                  tokenError={prefixTokenError}
                  locale={locale}
                />
              )}

              {settingsSubTab === 'mention-self' && (
                <LarkAvatarWakeCommandEditor
                  command={mentionSelfCmd}
                  onChange={setMentionSelfCmd}
                  defaults={wakeGlobalDefaults}
                  agents={agents.data}
                  capabilities={capabilities.data}
                  hasMainSession={hasMainSession}
                  companionName={companion.name}
                  accountName={status.data?.account?.name}
                  onAdoptMain={triggerAdoptMain}
                  locale={locale}
                />
              )}

              {settingsSubTab === 'general' && <>
              {/* 核心 #1：账号与连接状态 */}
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
                  <div><span className={field}>{L("同步", "Sync")}</span><p className="mt-1 text-[12px] text-zinc-700">{connectionMeta.syncStatusLabel}</p><p className="mt-0.5 text-[10px] text-zinc-400">{status.data?.lastSyncedAt ? L(`最近 ${fullTime(status.data.lastSyncedAt)}`, `Synced ${fullTime(status.data.lastSyncedAt)}`) : L("等待首次同步", "Waiting for first sync")}</p></div>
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

              {/* 核心 #2：执行大脑（Agent + 默认模型） */}
              <SettingsCard fieldId="avatar-agent-model">
                <SettingsSectionHeader
                  icon={Bot}
                  title={L("执行大脑（Agent 与模型）", "Execution Brain (Agent & Model)")}
                  description={L("选择响应个人飞书分身对话的默认 Agent 与模型；推理强度、目录与超时已收进下方运行高级区。", "Choose the default Agent and model for personal Lark Avatar replies. Effort, workspace, and timeout live in Runtime Advanced below.")}
                />
                <div className="grid gap-4 sm:grid-cols-2">
                  <label className="flex flex-col"><span className={field}>Agent</span><CompactSelect options={agentOptions} value={agentId} placeholder={L("选择 Agent", "Select Agent")} disabledText={L("没有可用 Agent", "No available Agents")} popupWidth={380} onChange={value => { setAgentId(value); setModel(''); setReasoningEffort(''); }}/></label>
                  <div className="flex flex-col"><span className={field}>{L("默认模型", "Default Model")}</span><ModelSelect key={agentId} models={models.data?.models ?? []} defaultModel={models.data?.defaultModel} value={model} onChange={setModel} popupWidth={380} locale={locale} testIdPrefix="lark-avatar-default-model"/></div>
                </div>
                <p className="mt-2.5 text-[11px] leading-5 text-zinc-400">{models.isFetching ? L("正在读取 Agent 能力…", "Loading Agent capabilities…") : models.data?.warning || L("修改 Agent 配置后，下一次触发会创建对应的新会话。", "Changes apply to new sessions created on the next trigger.")}</p>
              </SettingsCard>

              {/* 核心 #3：收消息范围 */}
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

              {/* 核心 #4：进哪聊（会话路由）与谁来回（回复转发策略） */}
              <SettingsCard>
                <SettingsSectionHeader
                  icon={MessageCircle}
                  title={L("会话路由与回复转发", "Session Route & Reply Forwarding")}
                  description={L("决定收到触发消息后进入哪个会话，以及 Agent 回复如何发回飞书。", "Choose which session handles triggered messages and how Agent replies are forwarded back to Lark.")}
                />
                <div className="space-y-3">
                  <div className="rounded-xl border border-zinc-200 px-3.5 py-3" data-settings-field="message-route">
                    <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                      <div className="min-w-0">
                        <p className="text-[13px] font-medium text-zinc-900">{L("消息路由（进哪聊）", "Message Route (Target Session)")}</p>
                        <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">{L("独立替身：按聊天/话题复用替身会话；主会话：直接汇入主会话上下文，主会话忙时自动排队。", "Avatar: reuse per-chat avatar session; Main: route into your main session and queue when busy.")}</p>
                      </div>
                      <div className="w-full shrink-0 sm:w-[240px]">
                        <Segmented<'avatar' | 'main'>
                          ariaLabel={L("消息路由", "Message route")}
                          value={messageRoute}
                          onChange={setMessageRoute}
                          options={[
                            { value: 'avatar', label: L("独立替身", "Avatar") },
                            { value: 'main', label: L("主会话", "Main") }
                          ]}
                        />
                      </div>
                    </div>
                    {messageRoute === 'main' && !hasMainSession && (
                      <div className="mt-2.5" data-testid="avatar-missing-main-warning">
                        <SettingsEmptyOrErrorCard
                          kind="warning"
                          compact
                          title={L("尚未认领主会话", "No main session adopted yet")}
                          description={L("当前已选择「汇入主会话」，但尚未指定主会话；请先认领一个主会话，或切回「独立替身」。", "You selected Main Session routing, but no main session is adopted yet. Adopt one now or switch back to Avatar.")}
                          actionLabel={L("去认领主会话", "Adopt Main Session")}
                          onAction={triggerAdoptMain}
                        />
                      </div>
                    )}
                  </div>

                  <div className="rounded-xl border border-zinc-200 px-3.5 py-3" data-testid="reply-forward-mode-section" data-settings-field="reply-forward-mode">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <p className="text-[13px] font-medium text-zinc-900">{L("飞书回复转发策略", "Reply forwarding strategy")}</p>
                        {activeReplyForwardMeta.badge && (
                          <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${replyForwardMode === 'none' ? 'bg-emerald-50 text-emerald-700' : 'bg-zinc-100 text-zinc-600'}`}>
                            {activeReplyForwardMeta.badge}
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">{L("选择 /ai 或 @自己 触发后 Agent 文本如何发回当前飞书会话。", "Choose how triggered replies are delivered back to Lark.")}</p>
                    </div>
                    <div
                      role="radiogroup"
                      aria-label={L("飞书回复转发策略", "Reply forwarding strategy")}
                      data-testid="reply-forward-mode-group"
                      className="mt-3 grid grid-cols-1 items-stretch gap-2 sm:grid-cols-3"
                    >
                      {replyForwardOptions.map(option => {
                        const active = replyForwardMode === option.value;
                        return (
                          <button
                            key={option.value}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            data-testid={`reply-forward-mode-${option.value}`}
                            onClick={() => setReplyForwardMode(option.value)}
                            className={`flex h-full flex-col justify-between rounded-xl border px-3 py-2.5 text-left transition-colors ${active ? 'border-zinc-900 bg-zinc-50/90 shadow-[0_1px_2px_rgba(24,24,27,.06)] ring-1 ring-zinc-900/10' : 'border-zinc-200 bg-white hover:border-zinc-300 hover:bg-zinc-50/50'}`}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                                <span className={`text-[12px] font-semibold leading-5 ${active ? 'text-zinc-900' : 'text-zinc-700'}`}>{option.label}</span>
                                {option.badge && (
                                  <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-none ${option.value === 'none' ? 'bg-emerald-50 text-emerald-700' : 'bg-zinc-100 text-zinc-500'}`}>
                                    {option.badge}
                                  </span>
                                )}
                              </span>
                              <span className={`mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full border transition-colors ${active ? 'border-zinc-900 bg-zinc-900 text-white' : 'border-zinc-300 text-transparent'}`}>
                                <Check size={10}/>
                              </span>
                            </div>
                            <p className="mt-1.5 text-[11px] leading-4 text-zinc-500">{option.cardSummary}</p>
                          </button>
                        );
                      })}
                    </div>
                    <p
                      data-testid="reply-forward-mode-description"
                      className={`mt-2.5 rounded-lg px-3 py-2 text-[11px] leading-5 ${replyForwardMode === 'none' ? 'bg-emerald-50/70 text-emerald-800' : 'bg-zinc-50 text-zinc-600'}`}
                    >
                      {activeReplyForwardMeta.description}
                    </p>
                    <p className="mt-1.5 text-[11px] leading-4 text-zinc-400">
                      {replyForwardSummary}
                    </p>
                  </div>
                </div>
              </SettingsCard>

              {/* 表情触发已归位至「飞书机器人 › 表情触发」：此处仅提供只读状态与一键跳转，避免重复编辑器 */}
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

              {/* 折叠高级区 #1：回复样式、触发前缀、已读表情回执与署名 */}
              <SettingsDisclosureSection
                groupId="avatar-reply-advanced"
                icon={SlidersHorizontal}
                title={L('回复位置、触发前缀、已读回执与署名', 'Reply Placement, Prefix, Read-Receipt Emoji & Signature')}
                description={L('调整回复位置、触发前缀、每轮上下文条数、已读回执表情与回复署名。', 'Customize reply placement, trigger prefix, context messages, read-receipt emojis, and signature.')}
                open={replyAdvOpen}
                onOpenChange={setReplyAdvOpen}
                customizedCount={replyAdvCustomized}
                summaryChips={[
                  `${L('前缀', 'Prefix')}: ${triggerPrefix}`,
                  L(`上下文 ${contextMessages} 条`, `${contextMessages} ctx msgs`),
                  emojiReactions ? L('已读表情回执开', 'Read-receipt emoji on') : L('已读表情回执关', 'Read-receipt emoji off')
                ]}
              >
                <div className="space-y-3">
                  <div className="grid gap-4 sm:grid-cols-2" data-settings-field="avatar-trigger-prefix">
                    <label className="flex flex-col">
                      <span className={field}>{L("触发前缀（仅本人触发）", "Trigger Prefix (You Only)")}</span>
                      <input className={`${input} font-mono`} value={triggerPrefix} placeholder="/ai" onChange={event => handleFlatTriggerPrefixChange(event.target.value)}/>
                      <p className="mt-1.5 text-[11px] leading-4 text-zinc-400">{L("本人发送该前缀开头或开头 @自己 的消息即触发；他人消息只作上下文。", "Only your messages with this prefix or @self trigger the Agent.")}</p>
                    </label>
                    <label className="flex flex-col">
                      <span className={field}>{L("每轮注入上下文条数（1–50）", "Context Messages per Turn (1–50)")}</span>
                      <input className={`${input} tabular-nums`} type="number" min={1} max={50} value={contextMessages} onChange={event => setContextMessages(Number(event.target.value) || 10)}/>
                      <p className="mt-1.5 text-[11px] leading-4 text-zinc-400">{L("每次触发时附上最近 N 条文字消息给 Agent，不影响本地历史留存上限。", "Includes the last N text messages as context per trigger.")}</p>
                    </label>
                  </div>

                  {replyForwardMode === 'none' && (
                    <p className="rounded-xl border border-amber-200/70 bg-amber-50/60 px-3.5 py-2 text-[11px] leading-5 text-amber-800">
                      {L("当前已选择「不在飞书回复」，下方回复位置与署名设置会继续保留，仅在重新开启飞书回复后生效。", "Lark replies are off; placement and signature settings remain saved for later.")}
                    </p>
                  )}

                  <div className="rounded-xl border border-zinc-200 px-3.5 py-3">
                    <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                      <div className="min-w-0"><p className="text-[13px] font-medium text-zinc-900">{L("话题内的消息", "Messages Inside a Thread")}</p><p className="mt-0.5 text-[11px] leading-5 text-zinc-500">{L("回复到原话题，或发到外面的主会话。", "Reply inside the thread or post to the main chat.")}</p></div>
                      <div className="w-full shrink-0 sm:w-[220px]"><Segmented<'in' | 'out'> ariaLabel={L("话题内的消息回复位置", "Thread reply target")} value={replyInTopic ? 'in' : 'out'} onChange={value => setReplyInTopic(value === 'in')} options={[{ value: 'in', label: L("话题内", "In Thread") }, { value: 'out', label: L("主会话", "Main Chat") }]}/></div>
                    </div>
                  </div>

                  <div className="rounded-xl border border-zinc-200 px-3.5 py-3">
                    <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                      <div className="min-w-0"><p className="text-[13px] font-medium text-zinc-900">{L("主会话的消息", "Messages in Main Chat")}</p><p className="mt-0.5 text-[11px] leading-5 text-zinc-500">{L("单聊和普通群都支持直接发送、引用回复或开话题回复。", "Send directly, quote-reply, or start a thread.")}</p></div>
                      <div className="w-full shrink-0 sm:w-[280px]"><Segmented<'direct' | 'quote' | 'thread'> ariaLabel={L("主会话的消息回复方式", "Main chat reply mode")} value={replyMode} onChange={setReplyMode} options={[{ value: 'direct', label: L("直接发送", "Send Directly") }, { value: 'quote', label: L("引用回复", "Quote Reply") }, { value: 'thread', label: L("开话题回复", "Reply in Thread") }]}/></div>
                    </div>
                  </div>

                  {/* #101 清晰区分「已读回执」与「表情触发任务」 */}
                  <div className="rounded-xl border border-zinc-200 px-3.5 py-3" data-settings-field="emoji-reactions">
                    <div className="flex items-center justify-between gap-4">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <p className="text-[13px] font-medium text-zinc-900">{L("收到消息随机贴表情（已读回执）", "Random Emoji Ack (Read Receipt)")}</p>
                          <SettingsStatusPill tone="neutral" size="xs">{L("仅作已读回执，非表情触发任务", "Read receipt only · Not a trigger")}</SettingsStatusPill>
                        </div>
                        <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">{L("触发后由替身在原消息上加 2–3 个随机表情作为「已收到」反馈；这与「飞书机器人 › 表情触发」完全独立。", "Reacts with 2–3 random emojis as an acknowledgement receipt after trigger; completely independent from Lark Bots › Emoji Trigger.")}</p>
                      </div>
                      <Switch size="small" className="shrink-0" aria-label={L("随机表情回应", "Random Emoji Ack")} checked={emojiReactions} onChange={setEmojiReactions}/>
                    </div>
                  </div>

                  <div className="flex flex-col rounded-xl border border-zinc-200 px-3.5 py-3">
                    <AiFieldHeader
                      label={<span className="text-[13px] font-medium text-zinc-900">{L("回复署名（可选）", "Reply Signature (Optional)")}</span>}
                      htmlFor="lark-avatar-reply-signature"
                      assist={
                        <AiTextAssistControl
                          mode="description_polish"
                          variant="pill"
                          size="xs"
                          popoverSide="top"
                          popoverAlign="end"
                          value={replySignature}
                          onChange={setReplySignature}
                          onFlash={signatureFlash.triggerFlash}
                          context={() => ({
                            field: L("飞书 AI 替身回复署名", "AI Avatar reply signature"),
                            purpose: L("附在飞书 AI 替身自动回复消息末尾的简短得体署名，例如「—— 🤖 数字分身」，单行且不超过 36 字", "Short signature appended to auto-replies (e.g., \"— 🤖 AI Avatar\")"),
                            maxChars: 36,
                            ...(status.data?.account?.name ? { extra: L(`飞书账号：${status.data.account.name}`, `Lark Account: ${status.data.account.name}`) } : {})
                          })}
                          testId="lark-avatar-signature-ai"
                        />
                      }
                    />
                    <input id="lark-avatar-reply-signature" className={`${input} ${signatureFlash.flashClass}`} value={replySignature} maxLength={100} onChange={event => setReplySignature(event.target.value)} placeholder={L("例如：—— 🤖 数字分身", "e.g., — 🤖 AI Avatar")}/>
                    <p className="mt-1.5 text-[11px] leading-4 text-zinc-400">{L("加在 Agent 发出的每条消息末尾；手动发送的消息不加。", "Appended to automated replies only; manual messages are unaffected.")}</p>
                  </div>
                </div>
              </SettingsDisclosureSection>

              {/* 折叠高级区 #3：运行环境、记忆作用域与留存清理 */}
              <SettingsDisclosureSection
                groupId="avatar-runtime-advanced"
                icon={Cpu}
                title={L('运行环境、记忆作用域与消息留存清理', 'Runtime, Memory Scope & Message Retention')}
                description={L('设置推理强度、宿主机工作目录、单轮超时、记忆隔离粒度与本地记录清理阈值。', 'Configure reasoning effort, host workspace, turn timeout, memory scope, and local message retention.')}
                open={runtimeAdvOpen}
                onOpenChange={setRuntimeAdvOpen}
                customizedCount={runtimeAdvCustomized}
                summaryChips={[
                  contextScope === 'anchor' ? L('按话题隔离记忆', 'Per-thread memory') : L('整会话共享记忆', 'Whole-chat memory'),
                  L(`保留 ${formatRetentionSummary(savedInboxMaxItems)}`, `Keep ${formatRetentionSummary(savedInboxMaxItems)}`),
                  L(`超时 ${agentTimeoutSeconds}s`, `Timeout ${agentTimeoutSeconds}s`)
                ]}
              >
                <div className="space-y-4">
                  <div className="grid gap-4 sm:grid-cols-2">
                    <label className="flex flex-col"><span className={field}>{L("推理强度", "Reasoning Effort")}</span><CompactSelect options={reasoningOptions} value={reasoningEffort} placeholder={L("选择推理强度", "Select reasoning effort")} disabledText={L("当前 Agent 未提供推理强度", "No reasoning options available")} disabled={!models.data?.reasoningEfforts.length} popupWidth={300} onChange={setReasoningEffort}/></label>
                    <div className="flex flex-col">
                      <span className={field}>{L("工作目录", "Workspace")}</span>
                      <div className="mt-1.5 flex items-start gap-2">
                        <div className="min-w-0 flex-1"><SuggestedValueInput size="compact" wrapperClassName="" value={workspace} onChange={setWorkspace} label={L("工作目录", "Workspace")} placeholder={L("留空使用默认工作目录", "Leave blank for default workspace")} suggestion={selectedAgent?.cwd || capabilities.data?.workingDirectory} suggestionLabel={L("使用 Agent 默认工作目录", "Use Agent default workspace")}/></div>
                        <button type="button" disabled={!capabilities.data?.directoryPicker || pickWorkspace.isPending} onClick={() => pickWorkspace.mutate()} className="inline-flex h-11 shrink-0 items-center gap-1.5 rounded-xl border border-zinc-300 bg-white px-3 text-[12.5px] font-medium text-zinc-700 transition-colors hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-40 sm:h-9 sm:rounded-lg sm:text-[12px]">{pickWorkspace.isPending ? <LoaderCircle size={12} className="animate-spin"/> : <FolderOpen size={13}/>}{L("选择", "Browse")}</button>
                      </div>
                    </div>
                    <label className="flex flex-col"><span className={field}>{L("单轮超时（秒）", "Turn Timeout (sec)")}</span><input className={`${input} tabular-nums`} type="number" min={0} max={86400} value={agentTimeoutSeconds} onChange={event => setAgentTimeoutSeconds(Math.min(86_400, Math.max(0, Number(event.target.value) || 0)))}/><p className="mt-1.5 text-[11px] leading-4 text-zinc-400">{L("0 表示不限制；超时后会结束本轮。", "0 = no limit; cancels turn after timeout.")}</p></label>
                    <div className="flex flex-col" data-settings-field="avatar-context-scope">
                      <span className={field}>{L("Agent 记忆范围", "Agent Memory Scope")}</span>
                      <Segmented<'anchor' | 'chat'> ariaLabel={L("Agent 记忆范围", "Agent Memory Scope")} className="mt-1.5" value={contextScope} onChange={setContextScope} options={[{ value: 'anchor', label: L("按话题隔离", "Per Thread") }, { value: 'chat', label: L("整个会话共享", "Whole Chat") }]}/>
                      <p className="mt-1.5 text-[11px] leading-4 text-zinc-400">{contextScope === 'anchor' ? L("每个飞书话题各自独立维护 Agent 记忆，互不串线。", "Each Lark thread maintains an isolated Agent session.") : L("同一聊天内的不同话题共用同一段 Agent 记忆。", "All threads in the same chat share one Agent session.")}</p>
                    </div>
                  </div>

                  {/* 消息记录保留与清理 */}
                  <div ref={retentionSectionRef} data-testid="lark-avatar-retention-section" data-settings-field="avatar-inbox-retention" className="rounded-xl border border-zinc-200 bg-zinc-50/40 p-3.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <Database size={14} className="text-zinc-500"/>
                      <h4 className="text-[13px] font-semibold text-zinc-900">{L("消息记录保留与清理", "Message Retention & Cleanup")}</h4>
                      <span className="rounded-full bg-zinc-200/70 px-2 py-0.5 text-[10px] text-zinc-600">{L(`当前 ${currentInboxCount} 条`, `Current ${currentInboxCount}`)}</span>
                      {savedCleanupWarnThreshold > 0 && currentInboxCount > savedCleanupWarnThreshold && (
                        <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-medium text-amber-800">{L("已超提醒阈值", "Over threshold")}</span>
                      )}
                    </div>
                    <div className="mt-3 grid gap-4 sm:grid-cols-2">
                      <label className="flex flex-col">
                        <span className={field}>{L("记录保留上限（条，0 表示不限制）", "Retention Limit (0 = unlimited)")}</span>
                        <input
                          data-testid="inbox-max-items-input"
                          aria-invalid={!parsedInboxMaxItems.ok}
                          className={`${input} tabular-nums`}
                          type="number"
                          inputMode="numeric"
                          min={0}
                          max={MAX_CONFIGURABLE_INBOX_ITEMS}
                          step={1}
                          value={inboxMaxItemsInput}
                          onChange={event => setInboxMaxItemsInput(event.target.value)}
                        />
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {([['60', L("默认 60", "Default 60")], ['200', L("200 条", "200")], ['500', L("500 条", "500")], ['0', L("不限制 (0)", "Unlimited (0)")]] as const).map(([val, label]) => (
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
                          ? <p className="mt-1.5 text-[11px] leading-4 text-red-600">{parsedInboxMaxItems.error}</p>
                          : <p className="mt-1.5 text-[11px] leading-4 text-zinc-400">{L("默认 60 条；设为 0 表示不限制。调小非零上限保存后会立即裁剪超出的最旧记录。", "Default 60; set to 0 for unlimited. Lowering trims oldest records on save.")}</p>}
                      </label>
                      <label className="flex flex-col">
                        <span className={field}>{L("超过多少条时打开提醒清理", "Warn to Clean Up Above")}</span>
                        <input
                          ref={thresholdInputRef}
                          data-testid="inbox-cleanup-threshold-input"
                          aria-invalid={!parsedCleanupThreshold.ok}
                          className={`${input} tabular-nums`}
                          type="number"
                          inputMode="numeric"
                          min={0}
                          max={MAX_CONFIGURABLE_INBOX_ITEMS}
                          step={1}
                          value={inboxCleanupWarnThresholdInput}
                          onChange={event => setInboxCleanupWarnThresholdInput(event.target.value)}
                        />
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {([['100', L("100 条", "100")], ['200', L("默认 200", "Default 200")], ['500', L("500 条", "500")], ['0', L("关闭提醒 (0)", "Off (0)")]] as const).map(([val, label]) => (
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
                          ? <p className="mt-1.5 text-[11px] leading-4 text-red-600">{parsedCleanupThreshold.error}</p>
                          : <p className="mt-1.5 text-[11px] leading-4 text-zinc-400">{L("默认 200 条；设为 0 关闭打开面板时的清理提醒。", "Default 200; set to 0 to disable cleanup warning.")}</p>}
                      </label>
                    </div>
                    <div className="mt-3 rounded-xl border border-zinc-200 bg-white px-3.5 py-2.5">
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                        <p className="text-[11.5px] font-medium text-zinc-700">
                          {L(`当前本地共 ${currentInboxCount} 条记录 · ${formatRetentionSummary(savedInboxMaxItems)}`, `Stored locally: ${currentInboxCount} messages · ${formatRetentionSummary(savedInboxMaxItems)}`)}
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
                </div>
              </SettingsDisclosureSection>

              <SettingsCard variant="warning" padding="sm" className="flex items-start gap-2.5">
                <CircleAlert size={15} className="mt-0.5 shrink-0 text-amber-600"/>
                <div><h4 className="text-[12px] font-semibold text-amber-900">{L("使用风险", "Risk Notice")}</h4><p className="mt-0.5 text-[11px] leading-5 text-amber-800">{L("替身以你的飞书身份读取和发送消息，Agent 输出会直接发出。请只监听可信会话，并确认 Agent 的权限边界。", "AI Avatar reads and sends messages as you. Monitor trusted chats only and review Agent permissions.")}</p></div>
              </SettingsCard>
              </>}

              <SettingsDirtyBar
                dirty={dirty}
                saving={saveConfig.isPending}
                saveDisabled={Boolean(saveValidationError)}
                disabledReason={saveValidationError}
                savedMessage={savedNotice}
                errorMessage={saveConfig.error ? errorText(saveConfig.error) : undefined}
                saveLabel={L("保存配置", "Save Settings")}
                onSave={() => saveConfig.mutate()}
                onDiscard={handleDiscard}
              />
            </div>
          </div>
        </div>
      )}
      {createPortal(toast.toast, document.body)}
    </div>
  );
}
