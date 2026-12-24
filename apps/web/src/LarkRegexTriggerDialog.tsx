import { memo, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useMemoizedFn } from 'ahooks';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Switch } from 'antd';
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  CornerDownRight,
  ExternalLink,
  Filter,
  Gauge,
  Hash,
  Info,
  LoaderCircle,
  Maximize2,
  MessageSquare,
  MessagesSquare,
  PanelRightClose,
  PanelRightOpen,
  Play,
  Plus,
  RefreshCw,
  Regex,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  UserCheck,
  Users,
  UserX,
  Wand2,
  X,
  Zap
} from 'lucide-react';
import { openAppDialog } from './dialog-store';
import { LarkWatchDialog, type WatchEditorTab } from './LarkWatchDialog';
import {
  api,
  type LarkBotChatItem,
  type LarkBotConfig,
  type LarkPreviewChatMessage,
  type LarkRegexBackfillItemResult,
  type LarkRegexMatchSpan,
  type LarkRegexPromptTemplate,
  type LarkRegexReplyMode,
  type LarkRegexSenderBlockReason,
  type LarkRegexSenderPolicy,
  type LarkRegexThreadTriggerPolicy,
  type LarkRegexTriggerHit,
  type LarkRegexTriggerRule
} from './api';
import { AiTextAssistControl, LLM_UNCONFIGURED_TOOLTIP, useAiFlash } from './AiTextAssist';
import { CompactSelect } from './CompactSelect';
import { HoverTooltip } from './HoverTooltip';
import { ConfirmDialog, IconButton, SlidingSegmented } from './ui-controls';
import { useToast } from './Toast';
import { useSettingsDeepLink, useSettingsDirtyGuard } from './settings/settings-context';
import { focusInvalidField } from './settings/form-validation';
import {
  InlineFieldError,
  RequiredMark,
  SettingsDisclosureSection
} from './settings/SettingsPrimitives';
import {
  computeBackfillSelectionStats,
  DEFAULT_ALL_MEMBERS_RATE_LIMIT_MAX,
  DEFAULT_REGEX_QUICK_PROMPTS,
  describeBotAllowlistStatus,
  evaluatePreviewMessageSenderPolicy,
  FALLBACK_PROMPT_TEMPLATES,
  FALLBACK_TEMPLATE_VARIABLES,
  formatLarkMessageClock,
  insertVariableAtCursor,
  MAX_REGEX_RATE_LIMIT_PER_MINUTE,
  normalizeRegexFlagSet,
  splitTextByMatchSpans,
  toggleRegexFlag,
  validateRegexTriggerSaveInput,
  type RegexRuleValidationIssue
} from './lark-regex-trigger-utils';
import './lark-regex-trigger.css';
import { bi, useBi, useLocale } from './i18n';
import { useApproxTokens } from './token-count';

interface LarkRegexTriggerDialogProps {
  onClose(): void;
  onOpenSession(sessionId: string): void;
  onOpenLarkSettings(): void;
  embedded?: boolean;
}

type PreviewFilterMode = 'all' | 'matched';
type MobilePaneTab = 'config' | 'preview';

const FLAG_OPTIONS: ReadonlyArray<{ flag: 'i' | 'm' | 's'; label: string; tip: string }> = [
  { flag: 'i', label: 'i', get tip() { return bi("忽略大小写（默认开启）", "Case-insensitive (default)"); } },
  { flag: 'm', label: 'm', get tip() { return bi("多行模式：^ 和 $ 匹配每行首尾", "Multiline: ^ and $ match line boundaries"); } },
  { flag: 's', label: 's', get tip() { return bi("单行模式：点号 . 同时匹配换行符", "Dotall: . matches newlines"); } }
];

const initialLetter = (name?: string) => (name?.trim()?.[0] ?? '?').toUpperCase();

function CircleAvatar({ name, src, isBot = false, size = 28 }: { name?: string; src?: string; isBot?: boolean; size?: number }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [src]);
  if (src && !broken) {
    return (
      <img
        src={src}
        alt={name ?? ''}
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={() => setBroken(true)}
        className="shrink-0 rounded-full object-cover ring-1 ring-zinc-200/80"
        style={{ width: size, height: size }}
      />
    );
  }
  return (
    <span
      className={`grid shrink-0 place-items-center rounded-full font-semibold ${
        isBot ? 'bg-sky-50 text-sky-700 ring-1 ring-sky-200' : 'bg-zinc-900 text-white'
      }`}
      style={{ width: size, height: size, fontSize: Math.max(10, Math.round(size * 0.38)) }}
    >
      {isBot ? <Bot size={Math.max(12, Math.round(size * 0.5))} /> : initialLetter(name)}
    </span>
  );
}

function ChatBubbleSkeletons() {
  const L = useBi();
  const widths = ['w-[74%]', 'w-[58%]', 'w-[84%]', 'w-[62%]', 'w-[70%]'];
  return (
    <div className="space-y-4 px-1 py-1" aria-label={L("正在加载群聊消息", "Loading group messages")} role="status">
      {widths.map((widthClass, idx) => (
        <div
          key={idx}
          className="ui-regex-skeleton-row flex items-start gap-2.5"
          style={{ animationDelay: `${idx * 45}ms` }}
        >
          <div className="ui-skeleton h-7 w-7 shrink-0 rounded-full bg-zinc-200/80" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex items-center gap-2">
              <div className="ui-skeleton h-3 w-16 rounded bg-zinc-200/80" />
              <div className="ui-skeleton h-2.5 w-12 rounded bg-zinc-200/60" />
            </div>
            <div className={`ui-skeleton h-14 ${widthClass} rounded-2xl rounded-tl-md bg-zinc-200/70`} />
          </div>
        </div>
      ))}
    </div>
  );
}

function HighlightedMessageText({ text, spans }: { text: string; spans: readonly LarkRegexMatchSpan[] }) {
  const segments = useMemo(() => splitTextByMatchSpans(text, spans), [text, spans]);
  return (
    <>
      {segments.map((segment, index) => (
        segment.matched
          ? <mark key={index} className="ui-regex-mark">{segment.text}</mark>
          : <span key={index}>{segment.text}</span>
      ))}
    </>
  );
}

const EMPTY_SPANS: readonly LarkRegexMatchSpan[] = [];

interface MemberDirectoryEntry {
  openId: string;
  name: string;
  source: 'group' | 'recent' | 'saved';
}

interface LarkGroupMemberPickerProps {
  tone: 'allow' | 'ignore';
  title: string;
  description: string;
  required?: boolean;
  invalid?: boolean;
  errorMessage?: string;
  pulseKey?: number;
  selectedIds: readonly string[];
  memberNameById: Record<string, string>;
  memberDirectory: readonly MemberDirectoryEntry[];
  chatId: string;
  membersLoading: boolean;
  membersError: boolean;
  open: boolean;
  onToggleOpen: () => void;
  onToggleMember: (openId: string, displayName?: string) => void;
  onClear: () => void;
  onAddManual: (openId: string) => void;
  testId: string;
  pickerToggleTestId: string;
  containerRef?: RefObject<HTMLDivElement | null>;
  inputRef?: RefObject<HTMLInputElement | null>;
}

function LarkGroupMemberPicker({
  tone,
  title,
  description,
  required = false,
  invalid = false,
  errorMessage,
  pulseKey = 0,
  selectedIds,
  memberNameById,
  memberDirectory,
  chatId,
  membersLoading,
  membersError,
  open,
  onToggleOpen,
  onToggleMember,
  onClear,
  onAddManual,
  testId,
  pickerToggleTestId,
  containerRef,
  inputRef
}: LarkGroupMemberPickerProps) {
  const L = useBi();
  const [search, setSearch] = useState('');
  const [manualId, setManualId] = useState('');

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return memberDirectory;
    return memberDirectory.filter(item =>
      item.name.toLowerCase().includes(q) || item.openId.toLowerCase().includes(q)
    );
  }, [memberDirectory, search]);

  const handleAddManual = () => {
    const id = manualId.trim();
    if (!id) return;
    onAddManual(id);
    setManualId('');
  };

  const Icon = tone === 'allow' ? UserCheck : UserX;

  return (
    <div
      ref={containerRef}
      data-testid={testId}
      data-invalid={invalid ? 'true' : 'false'}
      data-pulse={pulseKey}
      className={`rounded-xl border p-2.5 transition-colors ${
        invalid
          ? 'ui-regex-field-error-flash border-red-400 bg-red-50/40 ring-2 ring-red-100'
          : 'border-zinc-200/80 bg-zinc-50/60'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Icon size={13} className={invalid ? 'text-red-600' : 'text-zinc-500'} />
          <span className="text-[11px] font-semibold text-zinc-700">
            {title}
            {required && <RequiredMark />}
          </span>
          {selectedIds.length > 0 && (
            <span className="rounded-full bg-zinc-200/80 px-1.5 py-0.2 text-[10px] font-semibold tabular-nums text-zinc-700">
              {selectedIds.length}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {selectedIds.length > 0 && (
            <button
              type="button"
              onClick={onClear}
              className="inline-flex h-9 items-center rounded-lg px-2.5 text-[12px] text-zinc-500 transition-colors hover:bg-zinc-200/60 hover:text-zinc-800 sm:h-auto sm:rounded-md sm:px-1.5 sm:py-0.5 sm:text-[11px]"
            >
              {L("清空", "Clear")}
            </button>
          )}
          <button
            type="button"
            onClick={onToggleOpen}
            data-testid={pickerToggleTestId}
            className="inline-flex h-10 items-center gap-1 rounded-xl border border-zinc-200 bg-white px-3 text-[12px] font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900 sm:h-6 sm:rounded-md sm:px-2 sm:text-[11px]"
          >
            <Plus size={12} className={`${open ? 'rotate-45 transition-transform' : 'transition-transform'} sm:h-[11px] sm:w-[11px]`} />
            <span>
              {open
                ? L("收起成员列表", "Hide Picker")
                : tone === 'allow'
                  ? L("选择允许成员", "Pick Allowed Members")
                  : L("选择忽略成员", "Pick Members")}
            </span>
          </button>
        </div>
      </div>

      <p className="mt-1 text-[10px] leading-4 text-zinc-500">
        {description}
      </p>

      {invalid && errorMessage && (
        <p
          role="alert"
          data-testid={`${testId}-error`}
          className="mt-1.5 flex items-center gap-1 text-[11px] font-medium text-red-600"
        >
          <AlertTriangle size={12} className="shrink-0" />
          <span>{errorMessage}</span>
        </p>
      )}

      {selectedIds.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {selectedIds.map(openId => {
            const displayName = memberNameById[openId] || openId;
            return (
              <span
                key={openId}
                className="inline-flex max-w-full items-center gap-1 rounded-full border border-zinc-200 bg-white py-0.5 pl-2 pr-1 text-[11px] text-zinc-700 shadow-[0_1px_1px_rgba(0,0,0,.03)]"
              >
                <span className="max-w-[140px] truncate font-medium">{displayName}</span>
                {displayName !== openId && (
                  <span className="hidden max-w-[90px] truncate font-mono text-[9px] text-zinc-400 sm:inline">
                    {openId}
                  </span>
                )}
                <HoverTooltip content={tone === 'allow' ? L("移除成员", "Remove") : L("移除忽略", "Remove")}>
                  <button
                    type="button"
                    aria-label={tone === 'allow' ? L(`移除允许成员 ${displayName}`, `Remove allowed member ${displayName}`) : L(`移除忽略成员 ${displayName}`, `Remove ignored member ${displayName}`)}
                    onClick={() => onToggleMember(openId)}
                    className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-800 sm:h-4 sm:w-4"
                  >
                    <X size={13} className="sm:h-[10px] sm:w-[10px]" />
                  </button>
                </HoverTooltip>
              </span>
            );
          })}
        </div>
      )}

      {open && (
        <div className="mt-2 overflow-hidden rounded-xl border border-zinc-200 bg-white">
          <div className="flex items-center gap-2 border-b border-zinc-100 bg-zinc-50/70 px-2.5 py-1.5">
            <Search size={14} className="shrink-0 text-zinc-400 sm:h-3 sm:w-3" />
            <input
              type="text"
              value={search}
              onChange={event => setSearch(event.target.value)}
              placeholder={L("按成员姓名或 ou_ ID 搜索…", "Search by member name or ou_ ID…")}
              className="h-9 min-w-0 flex-1 bg-transparent text-[16px] text-zinc-800 placeholder:text-zinc-400 sm:h-6 sm:text-[11px]"
            />
            {search && (
              <button
                type="button"
                aria-label={L("清空成员搜索", "Clear member search")}
                onClick={() => setSearch('')}
                className="grid h-9 w-9 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-200/70 hover:text-zinc-700 sm:h-5 sm:w-5 sm:rounded"
              >
                <X size={14} className="sm:h-[10px] sm:w-[10px]" />
              </button>
            )}
          </div>

          <div className="max-h-[156px] overflow-y-auto p-1">
            {!chatId ? (
              <p className="px-2.5 py-3 text-center text-[11px] text-zinc-400">
                {L("请先在第 1 步选择目标群聊，再从群成员中勾选", "Select a target group in Step 1 first to browse members")}
              </p>
            ) : membersLoading && memberDirectory.length === 0 ? (
              <div className="flex items-center justify-center gap-1.5 py-3 text-[11px] text-zinc-400">
                <LoaderCircle size={12} className="animate-spin" />
                <span>{L("正在读取群成员…", "Loading group members…")}</span>
              </div>
            ) : filtered.length > 0 ? (
              filtered.map(member => {
                const checked = selectedIds.includes(member.openId);
                return (
                  <button
                    key={member.openId}
                    type="button"
                    onClick={() => onToggleMember(member.openId, member.name)}
                    className={`flex min-h-[46px] w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left transition-colors sm:min-h-0 sm:rounded-lg sm:px-2 sm:py-1.5 ${
                      checked ? 'bg-zinc-100 text-zinc-900' : 'text-zinc-700 hover:bg-zinc-50'
                    }`}
                  >
                    <span
                      className={`grid h-4 w-4 shrink-0 place-items-center rounded border transition-colors ${
                        checked ? 'border-zinc-900 bg-zinc-900 text-white' : 'border-zinc-300 bg-white text-transparent'
                      }`}
                    >
                      <Check size={10} />
                    </span>
                    <CircleAvatar name={member.name} size={22} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[12px] font-medium">{member.name}</span>
                        {member.source === 'recent' && (
                          <span className="shrink-0 rounded bg-zinc-100 px-1 py-0.2 text-[9px] text-zinc-500">{L("近期发言", "Recent")}</span>
                        )}
                      </div>
                      <p className="truncate font-mono text-[10px] text-zinc-400">{member.openId}</p>
                    </div>
                  </button>
                );
              })
            ) : (
              <p className="px-2.5 py-3 text-center text-[11px] text-zinc-400">
                {search
                  ? L("没有匹配的群成员", "No matching members")
                  : membersError
                    ? L("未获取到群成员列表（可能缺少通讯录/群成员权限），可在下方手动添加 open_id", "Could not fetch group members (missing scope); add an open_id manually below")
                    : L("暂未发现可选成员，可在下方手动添加 open_id", "No members found yet; add an open_id manually below")}
              </p>
            )}
          </div>

          <div className="flex items-center gap-1.5 border-t border-zinc-100 bg-zinc-50/70 px-2 py-1.5">
            <input
              ref={inputRef}
              type="text"
              value={manualId}
              onChange={event => setManualId(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  handleAddManual();
                }
              }}
              placeholder={L("或手动输入飞书 open_id（ou_…）回车添加", "Or enter Lark open_id (ou_…) and press Enter")}
              className="h-11 min-w-0 flex-1 rounded-xl border border-zinc-200 bg-white px-3 font-mono text-[16px] text-zinc-800 placeholder:font-sans placeholder:text-zinc-400 sm:h-7 sm:rounded-md sm:px-2 sm:text-[11px]"
            />
            <button
              type="button"
              disabled={!manualId.trim()}
              onClick={handleAddManual}
              className="inline-flex h-11 shrink-0 items-center rounded-xl bg-zinc-900 px-4 text-[13px] font-medium text-white hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-35 sm:h-7 sm:rounded-md sm:px-2.5 sm:text-[11px]"
            >
              {L("添加", "Add")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

interface LarkRegexMessageRowProps {
  msg: LarkPreviewChatMessage;
  matched: boolean;
  spans: readonly LarkRegexMatchSpan[];
  skippedBot: boolean;
  skippedIgnoredSender: boolean;
  blockedBySenderPolicy: boolean;
  senderBlockReason?: LarkRegexSenderBlockReason;
  collapsed: boolean;
  hasValidActiveRegex: boolean;
  isChecked: boolean;
  isBusy: boolean;
  triggered: boolean;
  hitSessionId?: string;
  failedReason?: string;
  botReady: boolean;
  onToggleSelect: (messageId: string) => void;
  onOpenSession: (sessionId: string) => void;
  onBackfillOne: (msg: LarkPreviewChatMessage, force: boolean) => void;
}

const LarkRegexMessageRow = memo(function LarkRegexMessageRow({
  msg,
  matched,
  spans,
  skippedBot,
  skippedIgnoredSender,
  blockedBySenderPolicy,
  senderBlockReason,
  collapsed,
  hasValidActiveRegex,
  isChecked,
  isBusy,
  triggered,
  hitSessionId,
  failedReason,
  botReady,
  onToggleSelect,
  onOpenSession,
  onBackfillOne
}: LarkRegexMessageRowProps) {
  const L = useBi();
  const isBotMsg = msg.senderType === 'app' || msg.senderType === 'bot';
  const timeStr = formatLarkMessageClock(msg.createdAt, msg.createTime);
  const senderBlockedLabel = senderBlockReason === 'specific_members_blocked'
    ? L("命中正则 · 将被发送人策略拦截（不在指定成员内）", "Matched · Blocked by sender policy (not in allowed members)")
    : senderBlockReason === 'bot_allowlist_unverified'
      ? L("命中正则 · 将被发送人策略校验（需匹配机器人白名单）", "Matched · Subject to bot allowlist check")
      : L("命中正则 · 将被发送人策略拦截（不在机器人白名单）", "Matched · Blocked by sender policy (not in bot allowlist)");

  return (
    <div
      className="ui-regex-msg-wrap"
      data-collapsed={collapsed ? 'true' : 'false'}
      aria-hidden={collapsed || undefined}
    >
      <div className="ui-regex-msg-inner">
        <div className="ui-regex-msg-card flex items-start gap-2 sm:gap-2.5">
          {/* 命中消息勾选框（用于批量补偿） */}
          <div className="mt-0.5 flex w-9 shrink-0 justify-center sm:mt-1.5 sm:w-5">
            {matched ? (
              <HoverTooltip content={triggered ? L("已补偿过（单条卡片仍可点重新补偿）", "Already backfilled (can re-run individually)") : isChecked ? L("取消勾选", "Deselect") : L("勾选纳入批量补偿", "Select for batch backfill")}>
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={isChecked}
                  aria-label={L(`勾选消息 ${msg.messageId}`, `Select message ${msg.messageId}`)}
                  onClick={() => onToggleSelect(msg.messageId)}
                  className="ui-press grid h-10 w-10 place-items-center rounded-lg touch-manipulation sm:h-4 sm:w-4 sm:rounded"
                >
                  <span
                    className={`grid h-5 w-5 place-items-center rounded border transition-colors sm:h-4 sm:w-4 ${
                      isChecked
                        ? 'border-sky-600 bg-sky-600 text-white'
                        : triggered
                          ? 'border-emerald-300 bg-emerald-50 text-emerald-600'
                          : 'border-zinc-300 bg-white text-transparent hover:border-zinc-500'
                    }`}
                  >
                    <Check key={isChecked ? 'on' : 'off'} size={11} className={`${isChecked ? 'ui-icon-pop' : ''} sm:h-[10px] sm:w-[10px]`} />
                  </span>
                </button>
              </HoverTooltip>
            ) : (
              <span className="h-4 w-4" />
            )}
          </div>

          <CircleAvatar name={msg.senderName} isBot={isBotMsg} size={28} />

          <div className="min-w-0 flex-1">
            {/* 发送人与状态徽标行 */}
            <div className="mb-1 flex flex-wrap items-center gap-1.5">
              <span className="max-w-[160px] truncate text-[11px] font-medium text-zinc-700">
                {msg.senderName}
              </span>
              {isBotMsg && (
                <span className="rounded-full bg-sky-50 px-1.5 py-0.2 text-[9px] font-medium text-sky-700">
                  
                  {L("机器人", "Bot")}
                </span>
              )}
              {msg.threadId && (
                <span className="inline-flex items-center gap-0.5 rounded-full bg-zinc-100 px-1.5 py-0.2 text-[9px] text-zinc-500">
                  <Hash size={8} />{L("话题", "Thread")}
                </span>
              )}
              {timeStr && <span className="text-[10px] tabular-nums text-zinc-400">{timeStr}</span>}
              {matched && !blockedBySenderPolicy && (
                <span className="inline-flex items-center gap-0.5 rounded-full bg-amber-100 px-1.5 py-0.2 text-[10px] font-semibold text-amber-800">
                  {L("命中", "Matched ")} {spans.length || 1} {L("处", "")}
                </span>
              )}
              {matched && blockedBySenderPolicy && (
                <span
                  data-testid="lark-regex-msg-sender-blocked"
                  className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.2 text-[10px] font-semibold ${
                    senderBlockReason === 'bot_allowlist_unverified'
                      ? 'border-amber-300 bg-amber-50 text-amber-800'
                      : 'border-red-200 bg-red-50 text-red-700'
                  }`}
                >
                  <ShieldAlert size={10} className="shrink-0" />
                  <span>{senderBlockedLabel}</span>
                </span>
              )}
              {skippedBot && (
                <span className="rounded-full bg-zinc-100 px-1.5 py-0.2 text-[10px] text-zinc-400">
                  
                  {L("已忽略机器人消息", "Bot message ignored")}
                </span>
              )}
              {skippedIgnoredSender && (
                <span className="inline-flex items-center gap-0.5 rounded-full bg-zinc-100 px-1.5 py-0.2 text-[10px] text-zinc-500">
                  <UserX size={9} />
                  <span>{L("已忽略该成员", "Ignored member")}</span>
                </span>
              )}
              {triggered && (
                hitSessionId ? (
                  <button
                    type="button"
                    onClick={() => onOpenSession(hitSessionId)}
                    className="ui-press inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-700 ring-1 ring-emerald-200/80 transition-colors hover:bg-emerald-100"
                  >
                    <CheckCircle2 size={10} />
                    <span>{L("已唤起 · 查看会话", "Triggered · Open Session")}</span>
                    <ExternalLink size={9} />
                  </button>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-700">
                    <CheckCircle2 size={10} />
                    
                    {L("已唤起", "Triggered")}
                  </span>
                )
              )}
            </div>

            {/* 飞书风格消息气泡 + 命中精确子串高亮 */}
            <div className="flex flex-col items-start gap-1.5">
              <div
                className={`ui-regex-bubble max-w-full whitespace-pre-wrap break-words rounded-2xl rounded-tl-md border px-3 py-2 text-[13px] leading-5 sm:max-w-[88%] sm:px-3.5 sm:py-2.5 ${
                  matched
                    ? 'bg-white text-zinc-900'
                    : hasValidActiveRegex
                      ? 'border-zinc-200/80 bg-white/80 text-zinc-500 opacity-75'
                      : 'border-zinc-200 bg-white text-zinc-800'
                }`}
                data-matched={matched ? 'true' : 'false'}
                data-sender-blocked={matched && blockedBySenderPolicy ? 'true' : 'false'}
                data-selected={isChecked ? 'true' : 'false'}
              >
                {matched && spans.length > 0 ? (
                  <HighlightedMessageText text={msg.text} spans={spans} />
                ) : (
                  msg.text || <span className="text-zinc-400">{L("（空消息）", "(Empty message)")}</span>
                )}
              </div>

              {/* 悬停/触屏单条一键补偿按钮 */}
              {matched && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    disabled={isBusy || !botReady}
                    data-busy={isBusy ? 'true' : 'false'}
                    data-active={triggered ? 'false' : 'true'}
                    onClick={() => onBackfillOne(msg, triggered)}
                    className={`ui-regex-hover-action ui-press inline-flex h-10 shrink-0 items-center gap-1.5 rounded-xl border px-3 text-[12px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 sm:h-7 sm:gap-1 sm:rounded-lg sm:px-2.5 sm:text-[11px] ${
                      triggered
                        ? 'border-zinc-200 bg-white text-zinc-600 hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900'
                        : 'border-zinc-900 bg-zinc-900 text-white hover:bg-zinc-800'
                    }`}
                  >
                    {isBusy ? (
                      <>
                        <LoaderCircle size={11} className="animate-spin" />
                        <span>{L("唤起中…", "Triggering…")}</span>
                      </>
                    ) : triggered ? (
                      <>
                        <RefreshCw size={10} />
                        <span>{L("重新补偿", "Re-run")}</span>
                      </>
                    ) : (
                      <>
                        <Play size={10} />
                        <span>{L("发起一轮补偿", "Run Backfill")}</span>
                      </>
                    )}
                  </button>
                </div>
              )}
            </div>

            {failedReason && (
              <p className="mt-1 flex items-center gap-1 text-[11px] text-red-600">
                <AlertTriangle size={11} className="shrink-0" />
                <span>{failedReason}</span>
              </p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
});

export function LarkRegexTriggerDialog({
  onClose,
  onOpenSession,
  onOpenLarkSettings,
  embedded = false
}: LarkRegexTriggerDialogProps) {
  const L = useBi();
  const locale = useLocale();
  const qc = useQueryClient();
  const toast = useToast();
  const { deepLink, navigateDeep, inSettingsCenter } = useSettingsDeepLink('lark-regex');
  const [panelMode, setPanelMode] = useState<'watch' | 'regex'>('watch');
  const [watchInitialMode, setWatchInitialMode] = useState<'wizard' | 'advanced'>('wizard');
  const [watchInitialTab, setWatchInitialTab] = useState<WatchEditorTab>('match');

  useEffect(() => {
    const anchor = deepLink?.fieldAnchor;
    if (!anchor) return;
    if (anchor === 'lark-watch-wizard') {
      setPanelMode('watch');
      setWatchInitialMode('wizard');
    } else if (anchor === 'lark-watch-context-window') {
      setPanelMode('watch');
      setWatchInitialMode('advanced');
      setWatchInitialTab('guard');
    } else if (anchor === 'lark-watch-advanced') {
      setPanelMode('watch');
      setWatchInitialMode('advanced');
      setWatchInitialTab('match');
    } else if (anchor === 'lark-regex-editor' || anchor === 'regex-filter-advanced' || anchor === 'regex-backfill-advanced') {
      setPanelMode('regex');
    }
  }, [deepLink?.fieldAnchor, deepLink?.nonce]);

  // 基础数据：机器人列表 & 已保存规则 + 模板
  const larkConfig = useQuery({
    queryKey: ['lark-config'],
    queryFn: api.larkConfig,
    refetchOnWindowFocus: false
  });
  const triggersQuery = useQuery({
    queryKey: ['lark-regex-triggers'],
    queryFn: api.larkRegexTriggers,
    refetchOnWindowFocus: false
  });

  const bots = larkConfig.data?.bots ?? [];
  const rules = triggersQuery.data?.rules ?? [];
  const templates = triggersQuery.data?.templates?.length ? triggersQuery.data.templates : FALLBACK_PROMPT_TEMPLATES;
  const variables = triggersQuery.data?.variables?.length ? triggersQuery.data.variables : FALLBACK_TEMPLATE_VARIABLES;

  // 当前编辑状态
  const [selectedRuleId, setSelectedRuleId] = useState<string | null>(null);
  const [initialized, setInitialized] = useState(false);
  const [ruleName, setRuleName] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [ignoreBotMessages, setIgnoreBotMessages] = useState(true);
  const [botId, setBotId] = useState('');
  const [chatId, setChatId] = useState('');
  const [chatName, setChatName] = useState('');
  const [chatSearch, setChatSearch] = useState('');
  const [pattern, setPattern] = useState('');
  const [flags, setFlags] = useState('i');
  const [replyMode, setReplyMode] = useState<LarkRegexReplyMode>('thread');
  const [threadTriggerPolicy, setThreadTriggerPolicy] = useState<LarkRegexThreadTriggerPolicy>('first_only');
  const [senderPolicy, setSenderPolicy] = useState<LarkRegexSenderPolicy>('bot_allowlist');
  const [allowedSenderIds, setAllowedSenderIds] = useState<string[]>([]);
  const [allowedSenderNames, setAllowedSenderNames] = useState<Record<string, string>>({});
  const [allowedMemberPickerOpen, setAllowedMemberPickerOpen] = useState(false);
  const [rateLimitEnabled, setRateLimitEnabled] = useState(true);
  const [rateLimitMaxPerMinute, setRateLimitMaxPerMinute] = useState(DEFAULT_ALL_MEMBERS_RATE_LIMIT_MAX);
  const [ignoredSenderIds, setIgnoredSenderIds] = useState<string[]>([]);
  const [ignoredSenderNames, setIgnoredSenderNames] = useState<Record<string, string>>({});
  const [memberPickerOpen, setMemberPickerOpen] = useState(false);
  const [validationIssue, setValidationIssue] = useState<RegexRuleValidationIssue | null>(null);
  const [validationPulseKey, setValidationPulseKey] = useState(0);
  const [promptTemplate, setPromptTemplate] = useState(FALLBACK_PROMPT_TEMPLATES[0]!.promptTemplate);
  const promptTemplateTokens = useApproxTokens(promptTemplate, locale);
  const [presetId, setPresetId] = useState<string | undefined>(FALLBACK_PROMPT_TEMPLATES[0]!.id);
  const [aiRegexExplanation, setAiRegexExplanation] = useState<string | undefined>();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [previewCollapsed, setPreviewCollapsed] = useState(false);
  const [promptModalOpen, setPromptModalOpen] = useState(false);

  // 预览与补偿状态
  const [filterMode, setFilterMode] = useState<PreviewFilterMode>('all');
  const [mobilePane, setMobilePane] = useState<MobilePaneTab>('config');
  const [selectedMessageIds, setSelectedMessageIds] = useState<Set<string>>(() => new Set());
  const [localBackfillResults, setLocalBackfillResults] = useState<Record<string, LarkRegexBackfillItemResult>>({});
  const [busyMessageIds, setBusyMessageIds] = useState<Set<string>>(() => new Set());
  const [savedNotice, setSavedNotice] = useState(false);
  const [baselineRuleSnapshot, setBaselineRuleSnapshot] = useState<string | null>(null);
  const [batchBackfillConfirmOpen, setBatchBackfillConfirmOpen] = useState(false);

  // 高亮闪烁、校验定位与撤销辅助
  const regexFlash = useAiFlash();
  const promptFlash = useAiFlash();
  const prevFlagsStackRef = useRef<string[]>([]);
  const promptTextareaRef = useRef<HTMLTextAreaElement>(null);
  const modalPromptTextareaRef = useRef<HTMLTextAreaElement>(null);
  const messagesScrollRef = useRef<HTMLDivElement>(null);
  const savedNoticeTimerRef = useRef<number | null>(null);
  const botFieldRef = useRef<HTMLDivElement>(null);
  const chatFieldRef = useRef<HTMLDivElement>(null);
  const chatSearchInputRef = useRef<HTMLInputElement>(null);
  const senderPolicySectionRef = useRef<HTMLElement>(null);
  const allowedMembersBoxRef = useRef<HTMLDivElement>(null);
  const allowedMemberInputRef = useRef<HTMLInputElement>(null);
  const patternFieldRef = useRef<HTMLDivElement>(null);
  const patternInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => () => {
    if (savedNoticeTimerRef.current !== null) window.clearTimeout(savedNoticeTimerRef.current);
  }, []);

  // ESC 关闭弹窗（先关闭大号 Prompt 编辑器弹窗；内嵌在设置中心时交由外层统一处理）
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (promptModalOpen) {
        event.preventDefault();
        setPromptModalOpen(false);
        return;
      }
      if (!embedded) onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [embedded, onClose, promptModalOpen]);

  const serializeRuleDraft = useCallback((s: {
    ruleName: string;
    enabled: boolean;
    ignoreBotMessages: boolean;
    botId: string;
    chatId: string;
    pattern: string;
    flags: string;
    replyMode: LarkRegexReplyMode;
    threadTriggerPolicy: LarkRegexThreadTriggerPolicy;
    senderPolicy: LarkRegexSenderPolicy;
    allowedSenderIds: string[];
    effectiveRateLimit: number;
    ignoredSenderIds: string[];
    promptTemplate: string;
    presetId?: string;
  }) => JSON.stringify(s), []);

  const effectiveRateLimit = senderPolicy === 'all_members'
    ? (rateLimitEnabled ? Math.min(MAX_REGEX_RATE_LIMIT_PER_MINUTE, Math.max(1, Math.floor(rateLimitMaxPerMinute || DEFAULT_ALL_MEMBERS_RATE_LIMIT_MAX))) : 0)
    : 0;

  const currentRuleSnapshot = useMemo(
    () => serializeRuleDraft({
      ruleName,
      enabled,
      ignoreBotMessages,
      botId,
      chatId,
      pattern,
      flags,
      replyMode,
      threadTriggerPolicy,
      senderPolicy,
      allowedSenderIds,
      effectiveRateLimit,
      ignoredSenderIds,
      promptTemplate,
      presetId
    }),
    [serializeRuleDraft, ruleName, enabled, ignoreBotMessages, botId, chatId, pattern, flags, replyMode, threadTriggerPolicy, senderPolicy, allowedSenderIds, effectiveRateLimit, ignoredSenderIds, promptTemplate, presetId]
  );

  const dirty = baselineRuleSnapshot !== null && currentRuleSnapshot !== baselineRuleSnapshot;

  const hydrateFromRule = (rule: LarkRegexTriggerRule) => {
    const nextFlags = rule.flags || 'i';
    const nextThreadPolicy: LarkRegexThreadTriggerPolicy = rule.threadTriggerPolicy === 'every_match' ? 'every_match' : 'first_only';
    const nextSenderPolicy: LarkRegexSenderPolicy = rule.senderPolicy === 'all_members' || rule.senderPolicy === 'specific_members'
      ? rule.senderPolicy
      : 'bot_allowlist';
    const nextAllowed = rule.allowedSenderIds ?? [];
    const rawLimit = typeof rule.rateLimitMaxPerMinute === 'number' && Number.isFinite(rule.rateLimitMaxPerMinute)
      ? Math.min(MAX_REGEX_RATE_LIMIT_PER_MINUTE, Math.max(0, Math.floor(rule.rateLimitMaxPerMinute)))
      : (nextSenderPolicy === 'all_members' ? DEFAULT_ALL_MEMBERS_RATE_LIMIT_MAX : DEFAULT_ALL_MEMBERS_RATE_LIMIT_MAX);
    const nextRateLimitEnabled = nextSenderPolicy === 'all_members' ? rawLimit > 0 : true;
    const nextRateLimitValue = rawLimit > 0 ? rawLimit : DEFAULT_ALL_MEMBERS_RATE_LIMIT_MAX;
    const nextEffectiveRateLimit = nextSenderPolicy === 'all_members' ? (nextRateLimitEnabled ? nextRateLimitValue : 0) : 0;
    const nextIgnored = rule.ignoredSenderIds ?? [];
    setSelectedRuleId(rule.id);
    setRuleName(rule.name);
    setEnabled(rule.enabled);
    setIgnoreBotMessages(rule.ignoreBotMessages);
    setBotId(rule.botId);
    setChatId(rule.chatId);
    setChatName(rule.chatName);
    setPattern(rule.pattern);
    setFlags(nextFlags);
    setReplyMode(rule.replyMode);
    setThreadTriggerPolicy(nextThreadPolicy);
    setSenderPolicy(nextSenderPolicy);
    setAllowedSenderIds(nextAllowed);
    setAllowedSenderNames(rule.allowedSenderNames ?? {});
    setAllowedMemberPickerOpen(false);
    setRateLimitEnabled(nextRateLimitEnabled);
    setRateLimitMaxPerMinute(nextRateLimitValue);
    setIgnoredSenderIds(nextIgnored);
    setIgnoredSenderNames(rule.ignoredSenderNames ?? {});
    setMemberPickerOpen(false);
    setValidationIssue(null);
    setPromptTemplate(rule.promptTemplate);
    setPresetId(rule.presetId);
    setAiRegexExplanation(undefined);
    setConfirmDelete(false);
    setSelectedMessageIds(new Set());
    setLocalBackfillResults({});
    prevFlagsStackRef.current = [];
    setBaselineRuleSnapshot(serializeRuleDraft({
      ruleName: rule.name,
      enabled: rule.enabled,
      ignoreBotMessages: rule.ignoreBotMessages,
      botId: rule.botId,
      chatId: rule.chatId,
      pattern: rule.pattern,
      flags: nextFlags,
      replyMode: rule.replyMode,
      threadTriggerPolicy: nextThreadPolicy,
      senderPolicy: nextSenderPolicy,
      allowedSenderIds: nextAllowed,
      effectiveRateLimit: nextEffectiveRateLimit,
      ignoredSenderIds: nextIgnored,
      promptTemplate: rule.promptTemplate,
      presetId: rule.presetId
    }));
  };

  const resetToNewRule = (defaultBotId?: string) => {
    const firstTemplate = templates[0] ?? FALLBACK_PROMPT_TEMPLATES[0]!;
    const nextBotId = defaultBotId ?? bots[0]?.appId ?? '';
    setSelectedRuleId(null);
    setRuleName('');
    setEnabled(true);
    setIgnoreBotMessages(true);
    setBotId(nextBotId);
    setChatId('');
    setChatName('');
    setPattern('');
    setFlags('i');
    setReplyMode('thread');
    setThreadTriggerPolicy('first_only');
    setSenderPolicy('bot_allowlist');
    setAllowedSenderIds([]);
    setAllowedSenderNames({});
    setAllowedMemberPickerOpen(false);
    setRateLimitEnabled(true);
    setRateLimitMaxPerMinute(DEFAULT_ALL_MEMBERS_RATE_LIMIT_MAX);
    setIgnoredSenderIds([]);
    setIgnoredSenderNames({});
    setMemberPickerOpen(false);
    setValidationIssue(null);
    setPromptTemplate(firstTemplate.promptTemplate);
    setPresetId(firstTemplate.id);
    setAiRegexExplanation(undefined);
    setConfirmDelete(false);
    setSelectedMessageIds(new Set());
    setLocalBackfillResults({});
    prevFlagsStackRef.current = [];
    setBaselineRuleSnapshot(serializeRuleDraft({
      ruleName: '',
      enabled: true,
      ignoreBotMessages: true,
      botId: nextBotId,
      chatId: '',
      pattern: '',
      flags: 'i',
      replyMode: 'thread',
      threadTriggerPolicy: 'first_only',
      senderPolicy: 'bot_allowlist',
      allowedSenderIds: [],
      effectiveRateLimit: 0,
      ignoredSenderIds: [],
      promptTemplate: firstTemplate.promptTemplate,
      presetId: firstTemplate.id
    }));
  };

  // 初次加载完成时：若有已保存规则自动选中首条，否则默认选中第一个机器人
  useEffect(() => {
    if (initialized) return;
    if (larkConfig.isLoading || triggersQuery.isLoading) return;
    setInitialized(true);
    if (rules.length > 0) {
      hydrateFromRule(rules[0]!);
    } else if (bots.length > 0) {
      resetToNewRule(bots[0]!.appId);
    }
  }, [initialized, larkConfig.isLoading, triggersQuery.isLoading, rules, bots]);

  const selectedBot: LarkBotConfig | undefined = useMemo(
    () => bots.find(item => item.appId === botId),
    [bots, botId]
  );
  const botAllowlistStatus = useMemo(
    () => describeBotAllowlistStatus(selectedBot),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedBot, locale]
  );

  // 拉取选中机器人所在群聊列表
  const chatsQuery = useQuery({
    queryKey: ['lark-bot-chats', botId],
    queryFn: () => api.larkBotChats(botId, { all: true }),
    enabled: Boolean(botId),
    staleTime: 20_000,
    retry: false,
    refetchOnWindowFocus: false
  });

  const chats = chatsQuery.data?.items ?? [];
  const filteredChats = useMemo(() => {
    const q = chatSearch.trim().toLowerCase();
    if (!q) return chats;
    return chats.filter(item =>
      item.name.toLowerCase().includes(q)
      || item.chatId.toLowerCase().includes(q)
      || (item.description ?? '').toLowerCase().includes(q)
    );
  }, [chats, chatSearch]);

  const selectedChat: LarkBotChatItem | undefined = useMemo(
    () => chats.find(item => item.chatId === chatId),
    [chats, chatId]
  );
  const resolvedChatName = selectedChat?.name || chatName || chatId;

  // 拉取选中群聊最近消息
  const messagesQuery = useQuery({
    queryKey: ['lark-bot-chat-messages', botId, chatId, selectedRuleId ?? 'draft'],
    queryFn: () => api.larkBotChatMessages(botId, chatId, { limit: 50 }),
    enabled: Boolean(botId && chatId),
    retry: false,
    refetchOnWindowFocus: false
  });

  const messages = messagesQuery.data?.items ?? [];
  const serverHitsByMessageId = messagesQuery.data?.hitsByMessageId ?? {};

  // 消息切换/加载后自动滚动到最新底部（像聊天记录一样）
  const prevLoadedChatRef = useRef('');
  useEffect(() => {
    const key = `${botId}:${chatId}:${messages.length}`;
    if (!messages.length || prevLoadedChatRef.current === key) return;
    prevLoadedChatRef.current = key;
    const container = messagesScrollRef.current;
    if (container) {
      window.requestAnimationFrame(() => {
        container.scrollTop = container.scrollHeight;
      });
    }
  }, [botId, chatId, messages.length]);

  // 拉取选中群聊成员（用于忽略指定用户多选，失败时静默降级为最近消息发送人 + 手动 open_id）
  const membersQuery = useQuery({
    queryKey: ['lark-bot-chat-members', botId, chatId],
    queryFn: () => api.larkChatMembers(botId, chatId),
    enabled: Boolean(botId && chatId),
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false
  });

  // 合并群成员接口、最近消息发送人与已保存允许/忽略成员，构造可视化选人候选列表
  const memberDirectory = useMemo<MemberDirectoryEntry[]>(() => {
    const byId = new Map<string, MemberDirectoryEntry>();
    for (const user of membersQuery.data?.users ?? []) {
      const id = user.openId?.trim();
      if (!id) continue;
      byId.set(id, { openId: id, name: user.name?.trim() || id, source: 'group' });
    }
    for (const msg of messages) {
      const id = msg.senderId?.trim();
      if (!id || msg.senderType === 'app' || msg.senderType === 'bot') continue;
      if (!byId.has(id)) {
        byId.set(id, { openId: id, name: msg.senderName?.trim() || id, source: 'recent' });
      }
    }
    for (const id of allowedSenderIds) {
      if (!byId.has(id)) {
        byId.set(id, { openId: id, name: allowedSenderNames[id]?.trim() || id, source: 'saved' });
      }
    }
    for (const id of ignoredSenderIds) {
      if (!byId.has(id)) {
        byId.set(id, { openId: id, name: ignoredSenderNames[id]?.trim() || id, source: 'saved' });
      }
    }
    return [...byId.values()];
  }, [membersQuery.data?.users, messages, allowedSenderIds, allowedSenderNames, ignoredSenderIds, ignoredSenderNames]);

  const memberNameById = useMemo(() => {
    const map: Record<string, string> = { ...ignoredSenderNames, ...allowedSenderNames };
    for (const item of memberDirectory) {
      if (item.name && item.name !== item.openId) map[item.openId] = item.name;
    }
    return map;
  }, [memberDirectory, ignoredSenderNames, allowedSenderNames]);

  const toggleAllowedMember = (openId: string, displayName?: string) => {
    const id = openId.trim();
    if (!id) return;
    setAllowedSenderIds(prev => {
      const next = prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id];
      if (next.length > 0 && validationIssue?.field === 'allowedMembers') {
        setValidationIssue(null);
      }
      return next;
    });
    if (displayName?.trim() && displayName.trim() !== id) {
      setAllowedSenderNames(prev => ({ ...prev, [id]: displayName.trim() }));
    }
  };

  const addManualAllowedMember = (rawId: string) => {
    const id = rawId.trim();
    if (!id) return;
    setAllowedSenderIds(prev => (prev.includes(id) ? prev : [...prev, id]));
    if (validationIssue?.field === 'allowedMembers') setValidationIssue(null);
  };

  const toggleIgnoredMember = (openId: string, displayName?: string) => {
    const id = openId.trim();
    if (!id) return;
    setIgnoredSenderIds(prev => (
      prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id]
    ));
    if (displayName?.trim() && displayName.trim() !== id) {
      setIgnoredSenderNames(prev => ({ ...prev, [id]: displayName.trim() }));
    }
  };

  const addManualIgnoredMember = (rawId: string) => {
    const id = rawId.trim();
    if (!id) return;
    if (!ignoredSenderIds.includes(id)) {
      setIgnoredSenderIds(prev => [...prev, id]);
    }
  };

  // 服务端防抖实时预匹配（带 ReDoS 校验 + 精确高亮区间 + 发送人策略诊断）
  const [previewState, setPreviewState] = useState<{
    loading: boolean;
    valid: boolean;
    error?: string;
    matchedCount: number;
    resultsById: Map<string, {
      matched: boolean;
      matches: LarkRegexMatchSpan[];
      skippedBot?: boolean;
      skippedIgnoredSender?: boolean;
      blockedBySenderPolicy?: boolean;
      senderBlockReason?: LarkRegexSenderBlockReason;
    }>;
  }>({
    loading: false,
    valid: true,
    matchedCount: 0,
    resultsById: new Map()
  });

  useEffect(() => {
    const trimmed = pattern.trim();
    if (!trimmed) {
      setPreviewState({ loading: false, valid: true, matchedCount: 0, resultsById: new Map() });
      return;
    }
    const controller = new AbortController();
    setPreviewState(prev => ({ ...prev, loading: true }));
    const timer = window.setTimeout(() => {
      void api.previewLarkRegexTrigger(
        {
          pattern,
          flags,
          ignoreBotMessages,
          ignoredSenderIds,
          senderPolicy,
          allowedSenderIds,
          ...(botId ? { botId } : {}),
          messages: messages.map(item => ({
            messageId: item.messageId,
            text: item.text,
            ...(item.senderId ? { senderId: item.senderId } : {}),
            senderType: item.senderType
          }))
        },
        { signal: controller.signal }
      ).then(res => {
        if (controller.signal.aborted) return;
        const map = new Map<string, {
          matched: boolean;
          matches: LarkRegexMatchSpan[];
          skippedBot?: boolean;
          skippedIgnoredSender?: boolean;
          blockedBySenderPolicy?: boolean;
          senderBlockReason?: LarkRegexSenderBlockReason;
        }>();
        for (const item of res.results) {
          map.set(item.messageId, {
            matched: item.matched,
            matches: item.matches,
            ...(item.skippedBot ? { skippedBot: true } : {}),
            ...(item.skippedIgnoredSender ? { skippedIgnoredSender: true } : {}),
            ...(item.blockedBySenderPolicy ? { blockedBySenderPolicy: true } : {}),
            ...(item.senderBlockReason ? { senderBlockReason: item.senderBlockReason } : {})
          });
        }
        setPreviewState({
          loading: false,
          valid: res.valid,
          error: res.error,
          matchedCount: res.matchedCount,
          resultsById: map
        });
      }).catch(error => {
        if (controller.signal.aborted) return;
        setPreviewState(prev => ({
          ...prev,
          loading: false,
          valid: false,
          error: error instanceof Error ? error.message : L("正则预匹配校验失败", "Regex preview validation failed")
        }));
      });
    }, 180);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [pattern, flags, ignoreBotMessages, ignoredSenderIds, senderPolicy, allowedSenderIds, botId, messages]);

  // 计算命中统计与勾选状态
  const localTriggeredIds = useMemo(() => {
    const set = new Set<string>();
    for (const [id, result] of Object.entries(localBackfillResults)) {
      if (result.status === 'triggered' || result.alreadyTriggered) set.add(id);
    }
    return set;
  }, [localBackfillResults]);

  const selectionStats = useMemo(
    () => computeBackfillSelectionStats(
      messages,
      previewState.resultsById,
      serverHitsByMessageId,
      localTriggeredIds,
      selectedMessageIds
    ),
    [messages, previewState.resultsById, serverHitsByMessageId, localTriggeredIds, selectedMessageIds]
  );

  // 当正则改变导致部分已选消息不再命中时，自动剔除失效勾选
  useEffect(() => {
    setSelectedMessageIds(current => {
      if (!current.size) return current;
      const validSet = new Set(selectionStats.matchedIds);
      let changed = false;
      const next = new Set<string>();
      for (const id of current) {
        if (validSet.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : current;
    });
  }, [selectionStats.matchedIds]);

  // 规则 CRUD Mutations
  const saveRule = useMutation({
    mutationFn: async () => {
      const savedIgnoredNames: Record<string, string> = {};
      for (const id of ignoredSenderIds) {
        const resolved = memberNameById[id]?.trim();
        if (resolved && resolved !== id) savedIgnoredNames[id] = resolved;
      }
      const savedAllowedNames: Record<string, string> = {};
      for (const id of allowedSenderIds) {
        const resolved = memberNameById[id]?.trim();
        if (resolved && resolved !== id) savedAllowedNames[id] = resolved;
      }
      const payload = {
        name: ruleName.trim() || L(`${resolvedChatName || '群聊'} 正则唤起`, `${resolvedChatName || 'Group'} Regex Trigger`),
        enabled,
        botId,
        chatId,
        chatName: resolvedChatName,
        pattern,
        flags: normalizeRegexFlagSet(flags),
        replyMode,
        threadTriggerPolicy,
        senderPolicy,
        allowedSenderIds,
        allowedSenderNames: savedAllowedNames,
        rateLimitMaxPerMinute: senderPolicy === 'all_members' ? effectiveRateLimit : null,
        promptTemplate,
        presetId: presetId ?? null,
        ignoreBotMessages,
        ignoredSenderIds,
        ignoredSenderNames: savedIgnoredNames
      };
      if (selectedRuleId) {
        return api.updateLarkRegexTrigger(selectedRuleId, payload);
      }
      return api.createLarkRegexTrigger(payload);
    },
    onSuccess: ({ rule }) => {
      const nextSenderPolicy: LarkRegexSenderPolicy = rule.senderPolicy === 'all_members' || rule.senderPolicy === 'specific_members'
        ? rule.senderPolicy
        : 'bot_allowlist';
      const nextRateLimit = typeof rule.rateLimitMaxPerMinute === 'number'
        ? rule.rateLimitMaxPerMinute
        : (nextSenderPolicy === 'all_members' ? DEFAULT_ALL_MEMBERS_RATE_LIMIT_MAX : 0);
      setSelectedRuleId(rule.id);
      setRuleName(rule.name);
      setValidationIssue(null);
      setBaselineRuleSnapshot(serializeRuleDraft({
        ruleName: rule.name,
        enabled: rule.enabled,
        ignoreBotMessages: rule.ignoreBotMessages,
        botId: rule.botId,
        chatId: rule.chatId,
        pattern: rule.pattern,
        flags: rule.flags || 'i',
        replyMode: rule.replyMode,
        threadTriggerPolicy: rule.threadTriggerPolicy === 'every_match' ? 'every_match' : 'first_only',
        senderPolicy: nextSenderPolicy,
        allowedSenderIds: rule.allowedSenderIds ?? [],
        effectiveRateLimit: nextSenderPolicy === 'all_members' ? nextRateLimit : 0,
        ignoredSenderIds: rule.ignoredSenderIds ?? [],
        promptTemplate: rule.promptTemplate,
        presetId: rule.presetId
      }));
      setSavedNotice(true);
      if (savedNoticeTimerRef.current !== null) window.clearTimeout(savedNoticeTimerRef.current);
      savedNoticeTimerRef.current = window.setTimeout(() => setSavedNotice(false), 2200);
      toast.show(selectedRuleId ? L(`已更新规则「${rule.name}」`, `Updated rule "${rule.name}"`) : L(`已保存规则「${rule.name}」`, `Saved rule "${rule.name}"`), 'success');
      void qc.invalidateQueries({ queryKey: ['lark-regex-triggers'] });
    },
    onError: error => {
      toast.show(error instanceof Error ? error.message : L("保存规则失败", "Failed to save rule"), 'error');
    }
  });

  const toggleRuleEnabled = useMutation({
    mutationFn: ({ id, nextEnabled }: { id: string; nextEnabled: boolean }) =>
      api.updateLarkRegexTrigger(id, { enabled: nextEnabled }),
    onSuccess: ({ rule }) => {
      if (rule.id === selectedRuleId) setEnabled(rule.enabled);
      void qc.invalidateQueries({ queryKey: ['lark-regex-triggers'] });
      toast.show(rule.enabled ? L(`已启用「${rule.name}」`, `Enabled "${rule.name}"`) : L(`已暂停「${rule.name}」`, `Paused "${rule.name}"`), 'info');
    },
    onError: error => {
      toast.show(error instanceof Error ? error.message : L("切换启停失败", "Failed to toggle rule"), 'error');
    }
  });

  const deleteRule = useMutation({
    mutationFn: (id: string) => api.deleteLarkRegexTrigger(id),
    onSuccess: ({ id }) => {
      setConfirmDelete(false);
      toast.show(L("已删除正则监听规则", "Regex trigger rule deleted"), 'info');
      void qc.invalidateQueries({ queryKey: ['lark-regex-triggers'] });
      const remaining = rules.filter(item => item.id !== id);
      if (remaining.length > 0) hydrateFromRule(remaining[0]!);
      else resetToNewRule(botId || bots[0]?.appId);
    },
    onError: error => {
      toast.show(error instanceof Error ? error.message : L("删除规则失败", "Failed to delete rule"), 'error');
    }
  });

  // 历史命中补偿 Mutation（支持单条与批量）
  const runBackfill = async (targetMessages: LarkPreviewChatMessage[], force = false) => {
    if (!targetMessages.length || !botId || !chatId || !pattern.trim() || !previewState.valid) return;
    if (selectedBot && !selectedBot.setupComplete) {
      toast.show(L("该机器人尚未配置默认 Agent，请先前往「飞书设置」完成配置", "This bot has no default Agent configured yet. Set one in Lark Settings first."), 'error');
      return;
    }
    const targetIds = targetMessages.map(item => item.messageId);
    setBusyMessageIds(prev => {
      const next = new Set(prev);
      for (const id of targetIds) next.add(id);
      return next;
    });
    try {
      const res = await api.backfillLarkRegexTrigger({
        ...(selectedRuleId ? { ruleId: selectedRuleId } : {}),
        ruleName: ruleName.trim() || L(`${resolvedChatName || '群聊'} 历史补偿`, `${resolvedChatName || 'Group'} Backfill`),
        botId,
        chatId,
        chatName: resolvedChatName,
        pattern,
        flags: normalizeRegexFlagSet(flags),
        replyMode,
        promptTemplate,
        ignoreBotMessages,
        ignoredSenderIds,
        force,
        messages: targetMessages.map(item => ({
          messageId: item.messageId,
          text: item.text,
          ...(item.senderId ? { senderId: item.senderId } : {}),
          senderName: item.senderName,
          senderType: item.senderType,
          ...(item.threadId ? { threadId: item.threadId } : {}),
          ...(item.rootId ? { rootId: item.rootId } : {}),
          ...(item.parentId ? { parentId: item.parentId } : {}),
          msgType: item.msgType,
          createTime: item.createTime,
          createdAt: item.createdAt
        }))
      });
      setLocalBackfillResults(prev => {
        const next = { ...prev };
        for (const item of res.results) {
          next[item.messageId] = item;
        }
        return next;
      });
      setSelectedMessageIds(prev => {
        const next = new Set(prev);
        for (const item of res.results) {
          if (item.status === 'triggered' || item.alreadyTriggered) next.delete(item.messageId);
        }
        return next;
      });
      void qc.invalidateQueries({ queryKey: ['lark-regex-triggers'] });
      void qc.invalidateQueries({ queryKey: ['lark-bot-chat-messages', botId, chatId] });
      void qc.invalidateQueries({ queryKey: ['sessions'] });
      if (res.triggeredCount > 0 && res.failedCount === 0) {
        toast.show(
          res.triggeredCount === 1
            ? L(`已由「${selectedBot?.name || botId}」发起 1 轮补偿`, `Triggered 1 backfill turn via "${selectedBot?.name || botId}"`)
            : L(`已发起 ${res.triggeredCount} 轮历史命中补偿${res.skippedCount ? `（跳过 ${res.skippedCount} 条已补偿）` : ''}`, `Triggered ${res.triggeredCount} backfill turn(s)${res.skippedCount ? ` (skipped ${res.skippedCount} already backfilled)` : ''}`),
          'success'
        );
      } else if (res.failedCount > 0) {
        const firstReason = res.results.find(item => item.status === 'failed')?.reason;
        toast.show(firstReason || L(`部分补偿失败（成功 ${res.triggeredCount} / 失败 ${res.failedCount}）`, `Partial backfill failure (${res.triggeredCount} succeeded / ${res.failedCount} failed)`), 'error');
      } else if (res.skippedCount > 0) {
        toast.show(L("所选消息均已触发过补偿，已自动幂等跳过", "All selected messages were already backfilled (skipped)"), 'info');
      }
    } catch (error) {
      toast.show(error instanceof Error ? error.message : L("发起历史补偿失败", "Backfill failed"), 'error');
    } finally {
      setBusyMessageIds(prev => {
        const next = new Set(prev);
        for (const id of targetIds) next.delete(id);
        return next;
      });
    }
  };

  const handleApplyTemplate = (template: LarkRegexPromptTemplate) => {
    setPresetId(template.id);
    setPromptTemplate(template.promptTemplate);
    promptFlash.triggerFlash();
  };

  const handleInsertVariable = (token: string, useModalRef = false) => {
    const targetRef = useModalRef ? modalPromptTextareaRef : promptTextareaRef;
    const el = targetRef.current;
    const { nextValue, nextCursor } = insertVariableAtCursor(
      promptTemplate,
      token,
      el?.selectionStart,
      el?.selectionEnd
    );
    setPromptTemplate(nextValue);
    window.requestAnimationFrame(() => {
      if (targetRef.current) {
        targetRef.current.focus();
        targetRef.current.setSelectionRange(nextCursor, nextCursor);
      }
    });
  };

  const botOptions = useMemo(
    () => bots.map(bot => ({
      value: bot.appId,
      label: bot.name || bot.appId,
      meta: L(`${bot.defaultAgentId || '未配 Agent'} · ${bot.activeListening ? '监听中' : bot.listening ? '已开启监听' : '未监听'}`, `${bot.defaultAgentId || 'No Agent'} · ${bot.activeListening ? 'Listening' : bot.listening ? 'Enabled' : 'Off'}`)
    })),
    [bots]
  );

  const sampleMessagesForAi = useMemo(
    () => messages.filter(item => item.text.trim()).slice(-10).map(item => `${item.senderName}: ${item.text.slice(0, 140)}`),
    [messages]
  );

  const botSummaryForAi = selectedBot
    ? L(`机器人：${selectedBot.name}（Agent: ${selectedBot.defaultAgentId || '未配置'}，工作区: ${selectedBot.workspace || '默认'}，回复方式: ${replyMode === 'thread' ? '话题内唤起' : '主线程唤起'}）`, `Bot: ${selectedBot.name} (Agent: ${selectedBot.defaultAgentId || 'Unset'}, Workspace: ${selectedBot.workspace || 'Default'}, Reply: ${replyMode === 'thread' ? 'Thread' : 'Main'})`)
    : undefined;

  const focusValidationField = useCallback((issue: RegexRuleValidationIssue) => {
    setMobilePane('config');
    setValidationIssue(issue);
    setValidationPulseKey(prev => prev + 1);
    toast.show(issue.message, 'error');
    if (issue.field === 'allowedMembers') {
      setAllowedMemberPickerOpen(true);
    }
    const fieldIdMap: Record<RegexRuleValidationIssue['field'], string> = {
      bot: 'lark-regex-bot',
      chat: 'lark-regex-chat',
      allowedMembers: 'lark-regex-allowed-members',
      pattern: 'lark-regex-pattern'
    };
    focusInvalidField({ fieldId: fieldIdMap[issue.field] });
    window.requestAnimationFrame(() => {
      if (issue.field === 'bot') {
        botFieldRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      } else if (issue.field === 'chat') {
        chatFieldRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        chatSearchInputRef.current?.focus({ preventScroll: true });
      } else if (issue.field === 'allowedMembers') {
        allowedMembersBoxRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        window.requestAnimationFrame(() => allowedMemberInputRef.current?.focus({ preventScroll: true }));
      } else if (issue.field === 'pattern') {
        patternFieldRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        patternInputRef.current?.focus({ preventScroll: true });
      }
    });
  }, [toast]);

  const validateBeforeSave = useCallback((): RegexRuleValidationIssue | null => {
    return validateRegexTriggerSaveInput({
      botId,
      chatId,
      senderPolicy,
      allowedSenderIds,
      pattern,
      patternValid: previewState.valid,
      patternError: previewState.error
    });
  }, [botId, chatId, senderPolicy, allowedSenderIds, pattern, previewState.valid, previewState.error]);

  const handleAttemptSave = () => {
    if (saveRule.isPending) return;
    const issue = validateBeforeSave();
    if (issue) {
      focusValidationField(issue);
      return;
    }
    setValidationIssue(null);
    saveRule.mutate();
  };

  const hasValidActiveRegex = Boolean(pattern.trim() && previewState.valid);

  // 按当前所选机器人与草稿发送人策略即时计算右侧预览拦截诊断（与服务端预览结果一致且切换策略零延迟）
  const senderPolicyDiagnostics = useMemo(() => {
    const byId = new Map<string, { blocked: boolean; reason?: LarkRegexSenderBlockReason }>();
    let blockedCount = 0;
    if (!hasValidActiveRegex) {
      return { byId, blockedCount: 0 };
    }
    for (const msg of messages) {
      const info = previewState.resultsById.get(msg.messageId);
      if (!info?.matched) continue;
      const verdict = evaluatePreviewMessageSenderPolicy({
        msg,
        senderPolicy,
        allowedSenderIds,
        bot: selectedBot
      });
      byId.set(msg.messageId, verdict);
      if (verdict.blocked) blockedCount += 1;
    }
    return { byId, blockedCount };
  }, [hasValidActiveRegex, messages, previewState.resultsById, senderPolicy, allowedSenderIds, selectedBot]);

  const handleSaveRuleForGuard = useCallback(async () => {
    const issue = validateBeforeSave();
    if (issue) {
      focusValidationField(issue);
      return false;
    }
    try {
      setValidationIssue(null);
      await saveRule.mutateAsync();
      return true;
    } catch {
      return false;
    }
  }, [validateBeforeSave, focusValidationField, saveRule]);

  const handleDiscardRule = useCallback(() => {
    const existing = selectedRuleId ? rules.find(r => r.id === selectedRuleId) : undefined;
    if (existing) hydrateFromRule(existing);
    else resetToNewRule(botId || bots[0]?.appId);
  }, [selectedRuleId, rules, botId, bots]); // eslint-disable-line react-hooks/exhaustive-deps

  const { confirmBeforeSwitch } = useSettingsDirtyGuard('lark-regex', {
    dirty,
    saving: saveRule.isPending,
    label: L('群消息自动触发', 'Regex Triggers'),
    onSave: handleSaveRuleForGuard,
    onDiscard: handleDiscardRule
  });

  const switchRuleGuarded = (rule: LarkRegexTriggerRule) => {
    if (selectedRuleId === rule.id) return;
    confirmBeforeSwitch(() => hydrateFromRule(rule));
  };

  const newRuleGuarded = () => {
    confirmBeforeSwitch(() => resetToNewRule(botId || bots[0]?.appId));
  };

  const openBotSetupTarget = (targetAppId?: string, targetStep: 1 | 2 = 2) => {
    if (inSettingsCenter) {
      navigateDeep({
        category: 'lark',
        ...(targetAppId ? { itemId: targetAppId } : {}),
        step: targetStep
      });
    } else {
      onOpenLarkSettings?.();
    }
  };

  const filterAdvancedCustomizedCount = (!ignoreBotMessages ? 1 : 0)
    + (ignoredSenderIds.length > 0 ? 1 : 0)
    + (threadTriggerPolicy !== 'first_only' ? 1 : 0)
    + (flags !== 'i' ? 1 : 0);

  const getMessageHitInfo = (messageId: string): {
    triggered: boolean;
    sessionId?: string;
    failedReason?: string;
    triggerType?: 'realtime' | 'backfill';
  } => {
    const local = localBackfillResults[messageId];
    if (local) {
      if (local.status === 'triggered' || local.alreadyTriggered) {
        return { triggered: true, sessionId: local.sessionId, triggerType: 'backfill' };
      }
      if (local.status === 'failed') {
        return { triggered: false, failedReason: local.reason };
      }
    }
    const history = serverHitsByMessageId[messageId];
    const latestTriggered = history?.slice().reverse().find((hit: LarkRegexTriggerHit) => hit.status === 'triggered');
    if (latestTriggered) {
      return {
        triggered: true,
        sessionId: latestTriggered.sessionId,
        triggerType: latestTriggered.triggerType
      };
    }
    return { triggered: false };
  };

  const toggleSelectMessage = useMemoizedFn((messageId: string) => {
    setSelectedMessageIds(prev => {
      const next = new Set(prev);
      if (next.has(messageId)) next.delete(messageId);
      else next.add(messageId);
      return next;
    });
  });

  const handleOpenSessionStable = useMemoizedFn((sessionId: string) => onOpenSession(sessionId));
  const handleBackfillOne = useMemoizedFn((msg: LarkPreviewChatMessage, force: boolean) => {
    void runBackfill([msg], force);
  });

  const handleToggleSelectAllUncompensated = () => {
    const targetIds = selectionStats.uncompensatedMatchedIds;
    if (!targetIds.length) return;
    const allSelected = targetIds.every(id => selectedMessageIds.has(id));
    setSelectedMessageIds(prev => {
      const next = new Set(prev);
      if (allSelected) {
        for (const id of targetIds) next.delete(id);
      } else {
        for (const id of targetIds) next.add(id);
      }
      return next;
    });
  };

  const activePreset = templates.find(item => item.id === presetId);
  const visibleMatchedCount = previewState.matchedCount;
  const anyBatchBusy = selectionStats.matchedIds.some(id => busyMessageIds.has(id));

  const noBotsConfigured = !larkConfig.isLoading && bots.length === 0;

  const panelContent = (
      <div
        role={embedded ? undefined : 'dialog'}
        aria-modal={embedded ? undefined : 'true'}
        aria-label={embedded ? undefined : L("飞书群消息自动触发", "Lark Group Auto-Triggers")}
        className={embedded
          ? 'flex min-h-0 flex-1 flex-col overflow-hidden bg-white'
          : 'ui-dialog flex h-[100dvh] w-full max-w-none flex-col overflow-hidden rounded-none border-0 border-zinc-200 bg-white shadow-[0_24px_72px_rgba(12,13,16,.2)] sm:h-[min(880px,calc(100dvh-2rem))] sm:max-w-[1320px] sm:rounded-[16px] sm:border'}
      >
        {/* 顶层模式切换条：智能值守（Watch 向导 + 高级编辑） vs 经典正则唤起 */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-200/75 bg-zinc-50/55 px-4 py-2 sm:px-6">
          <div role="tablist" aria-label={L("群自动触发模式", "Group auto-trigger mode")} className="inline-flex items-center gap-1 rounded-xl border border-zinc-200/80 bg-white p-0.5">
            <button
              type="button"
              role="tab"
              aria-selected={panelMode === 'watch'}
              data-testid="lark-trigger-mode-watch"
              onClick={() => setPanelMode('watch')}
              className={`inline-flex min-h-[44px] items-center gap-1.5 rounded-lg px-3 text-[12px] font-medium transition-colors sm:min-h-0 sm:h-7 ${
                panelMode === 'watch'
                  ? 'bg-zinc-900 text-white shadow-sm'
                  : 'text-zinc-600 hover:text-zinc-900'
              }`}
            >
              <Wand2 size={12} />
              <span>{L("智能值守向导", "Smart Watch")}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={panelMode === 'regex'}
              data-testid="lark-trigger-mode-regex"
              onClick={() => setPanelMode('regex')}
              className={`inline-flex min-h-[44px] items-center gap-1.5 rounded-lg px-3 text-[12px] font-medium transition-colors sm:min-h-0 sm:h-7 ${
                panelMode === 'regex'
                  ? 'bg-zinc-900 text-white shadow-sm'
                  : 'text-zinc-600 hover:text-zinc-900'
              }`}
            >
              <Regex size={12} />
              <span>{L("经典正则唤起", "Classic Regex")}</span>
            </button>
          </div>
          {!embedded && (
            <IconButton label={L("关闭群消息自动触发", "Close Auto-Triggers")} onClick={onClose}>
              <X size={16} />
            </IconButton>
          )}
        </div>

        {panelMode === 'watch' ? (
          <LarkWatchDialog
            bots={bots}
            initialMode={watchInitialMode}
            initialAdvancedTab={watchInitialTab}
            onOpenLarkSettings={() => openBotSetupTarget(undefined, 1)}
            onOpenLlmSettings={() => {
              if (inSettingsCenter) {
                navigateDeep({ category: 'models-engines', section: 'llm' });
              } else {
                openAppDialog('agent');
              }
            }}
          />
        ) : (
        <>
        {/* 顶部标题栏：零机器人嵌入态不渲染空工作台顶栏 */}
        {embedded ? (
          !noBotsConfigured ? (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-zinc-100 px-4 py-2 sm:px-6">
            <span className="inline-flex items-center gap-1.5 text-[12px] text-zinc-500">
              <span className={`h-1.5 w-1.5 rounded-full ${rules.some(r => r.enabled) ? 'bg-emerald-500' : 'bg-zinc-300'}`}/>
              <span className="tabular-nums">{L(`${rules.filter(r => r.enabled).length} 条规则生效中`, `${rules.filter(r => r.enabled).length} active rule(s)`)}</span>
            </span>
            <div className="flex items-center gap-1.5">
              <HoverTooltip content={previewCollapsed ? L("展开右侧群聊预览与历史补偿栏", "Show message preview & backfill pane") : L("收起右侧预览栏，获得更宽敞的配置与 Prompt 编辑空间", "Collapse preview pane for wider rule & prompt editing")}>
                <button
                  type="button"
                  onClick={() => setPreviewCollapsed(prev => !prev)}
                  aria-pressed={!previewCollapsed}
                  data-testid="lark-regex-toggle-preview"
                  className="hidden h-8 items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-2.5 text-[12px] font-medium text-zinc-600 transition-colors hover:bg-zinc-50 hover:text-zinc-900 lg:inline-flex"
                >
                  {previewCollapsed ? <PanelRightOpen size={13} /> : <PanelRightClose size={13} />}
                  <span>{previewCollapsed ? L("展开预览", "Show Preview") : L("收起预览", "Hide Preview")}</span>
                </button>
              </HoverTooltip>
              <button
                type="button"
                onClick={newRuleGuarded}
                className="inline-flex h-10 items-center gap-1.5 rounded-xl border border-zinc-200 bg-white px-3 text-[12.5px] font-medium text-zinc-700 transition-colors hover:bg-zinc-50 hover:text-zinc-900 sm:h-8 sm:rounded-lg sm:px-2.5 sm:text-[12px]"
              >
                <Plus size={14} className="sm:h-[13px] sm:w-[13px]" />
                <span>{L("新建规则", "New Rule")}</span>
              </button>
            </div>
          </div>
          ) : null
        ) : (
          <header className="flex shrink-0 items-center justify-between gap-3 border-b border-zinc-200/80 px-3.5 py-2.5 sm:px-5 sm:py-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-zinc-900 text-white shadow-sm">
                <Regex size={15} />
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h2 className="truncate text-[15px] font-semibold tracking-tight text-zinc-900 sm:text-[16px]">
                    {L("飞书群聊正则唤起", "Group Regex Triggers")}
                  </h2>
                  <span className="hidden rounded-full bg-zinc-100 px-2 py-0.5 text-[11px] font-medium text-zinc-600 sm:inline-flex">
                    {rules.filter(r => r.enabled).length} {L("条生效中", "active")}
                  </span>
                </div>
                <p className="truncate text-[11px] text-zinc-500">
                  {L("实时匹配群消息自动唤起，支持话题 / 主线程模式、实时高亮筛选与历史命中补偿", "Auto-trigger bots when group messages match regex patterns with live preview & history backfill")}
                </p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {!noBotsConfigured && (
                <>
                  <HoverTooltip content={previewCollapsed ? L("展开右侧群聊预览与历史补偿栏", "Show message preview & backfill pane") : L("收起右侧预览栏，获得更宽敞的配置与 Prompt 编辑空间", "Collapse preview pane for wider rule & prompt editing")}>
                    <button
                      type="button"
                      onClick={() => setPreviewCollapsed(prev => !prev)}
                      aria-pressed={!previewCollapsed}
                      data-testid="lark-regex-toggle-preview"
                      className="hidden h-8 items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-2.5 text-[12px] font-medium text-zinc-600 transition-colors hover:bg-zinc-50 hover:text-zinc-900 lg:inline-flex"
                    >
                      {previewCollapsed ? <PanelRightOpen size={13} /> : <PanelRightClose size={13} />}
                      <span>{previewCollapsed ? L("展开预览", "Show Preview") : L("收起预览", "Hide Preview")}</span>
                    </button>
                  </HoverTooltip>
                  <button
                    type="button"
                    onClick={newRuleGuarded}
                    className="inline-flex h-10 items-center gap-1.5 rounded-xl border border-zinc-200 bg-white px-3 text-[12.5px] font-medium text-zinc-700 transition-colors hover:bg-zinc-50 hover:text-zinc-900 sm:h-8 sm:rounded-lg sm:px-2.5 sm:text-[12px]"
                  >
                    <Plus size={14} className="sm:h-[13px] sm:w-[13px]" />
                    <span>{L("新建规则", "New Rule")}</span>
                  </button>
                </>
              )}
              <IconButton label={L("关闭群聊正则唤起", "Close Regex Triggers")} onClick={onClose}>
                <X size={16} />
              </IconButton>
            </div>
          </header>
        )}

        {noBotsConfigured ? (
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-6 sm:px-6">
            <div className="mx-auto max-w-3xl">
              <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-zinc-200 bg-zinc-50/40 px-6 py-12 text-center">
                <div className="grid h-11 w-11 place-items-center rounded-xl bg-zinc-100 text-zinc-500">
                  <Bot size={20} />
                </div>
                <h3 className="mt-3 text-[14px] font-semibold text-zinc-900">{L("请先添加一个飞书机器人", "Add a Lark Bot First")}</h3>
                <p className="mt-1 max-w-md text-[12.5px] leading-5 text-zinc-500">
                  {L("群聊正则自动触发会复用机器人的凭证、默认 Agent 与安全门禁。完成机器人配置后即可在这里设定关键词/正则规则并预览群消息命中。", "Group regex triggers reuse your bot's credentials, default Agent, and safety gates. Add a Lark bot first to configure rules and preview live matches.")}
                </p>
                <button
                  type="button"
                  onClick={() => openBotSetupTarget(undefined, 1)}
                  className="ui-press mt-4 inline-flex h-10 items-center gap-1.5 rounded-lg bg-zinc-900 px-4 text-[13px] font-medium text-white transition-opacity hover:opacity-90 sm:h-9 sm:text-[12.5px]"
                >
                  {L("前往飞书机器人设置", "Open Lark Bot Settings")}
                </button>
              </div>
            </div>
          </div>
        ) : (
        <>
        {/* 已保存规则横向切换条 */}
        {rules.length > 0 && (
          <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-zinc-100 bg-zinc-50/70 px-3.5 py-2 no-scrollbar sm:px-5">
            {rules.map(rule => {
              const active = selectedRuleId === rule.id;
              return (
                <div
                  key={rule.id}
                  className={`group flex min-h-[44px] shrink-0 items-center gap-2 rounded-xl border px-3 py-1.5 text-[12.5px] transition-all sm:min-h-0 sm:gap-1.5 sm:px-2.5 sm:text-[12px] ${
                    active
                      ? 'border-zinc-300 bg-white text-zinc-900 shadow-sm'
                      : 'border-transparent bg-transparent text-zinc-600 hover:border-zinc-200/80 hover:bg-white/75 hover:text-zinc-900'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => switchRuleGuarded(rule)}
                    className="flex min-h-[36px] items-center gap-1.5 text-left sm:min-h-0"
                  >
                    <span
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                        rule.enabled ? 'bg-emerald-500 ui-status-pulse' : 'bg-zinc-300'
                      }`}
                    />
                    <span className="max-w-[130px] truncate font-medium">{rule.name}</span>
                    {rule.senderPolicy === 'all_members' && (
                      <span className="hidden shrink-0 rounded bg-sky-50 px-1.5 py-0.5 text-[10px] font-medium text-sky-700 sm:inline">
                        {L("全群", "All")}
                      </span>
                    )}
                    {rule.senderPolicy === 'specific_members' && (
                      <span className="hidden shrink-0 rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 sm:inline">
                        {L(`指定 ${rule.allowedSenderIds?.length ?? 0} 人`, `${rule.allowedSenderIds?.length ?? 0} allowed`)}
                      </span>
                    )}
                    <span className="hidden max-w-[96px] truncate rounded bg-zinc-100 px-1.5 py-0.5 text-[10px] text-zinc-500 sm:inline">
                      {rule.chatName}
                    </span>
                    <span className="rounded-full bg-zinc-100 px-1.5 py-0.5 text-[10px] tabular-nums text-zinc-500">
                      {rule.hitCount ?? 0}  {L("次", " hits")}
                    </span>
                  </button>
                  <HoverTooltip content={rule.enabled ? L("点击暂停规则", "Pause rule") : L("点击启用规则", "Enable rule")}>
                    <span className="inline-flex shrink-0 items-center pl-0.5">
                      <Switch
                        size="small"
                        className="shrink-0"
                        checked={rule.enabled}
                        loading={toggleRuleEnabled.isPending && toggleRuleEnabled.variables?.id === rule.id}
                        onChange={checked => toggleRuleEnabled.mutate({ id: rule.id, nextEnabled: checked })}
                      />
                    </span>
                  </HoverTooltip>
                </div>
              );
            })}
            <button
              type="button"
              onClick={newRuleGuarded}
              className={`inline-flex min-h-[44px] shrink-0 items-center gap-1 rounded-xl border border-dashed px-3 py-1.5 text-[12.5px] font-medium transition-colors sm:min-h-0 sm:px-2.5 sm:text-[12px] ${
                selectedRuleId === null
                  ? 'border-zinc-400 bg-white text-zinc-900 shadow-sm'
                  : 'border-zinc-300 text-zinc-500 hover:border-zinc-400 hover:bg-white hover:text-zinc-800'
              }`}
            >
              <Plus size={13} className="sm:h-3 sm:w-3" />
              {L("新建规则", "New Rule")}
            </button>
          </div>
        )}

        {/* 移动端单栏分段切换条（390px 零溢出） */}
        <div className="shrink-0 border-b border-zinc-100 bg-white px-3.5 py-2 lg:hidden">
          <SlidingSegmented
            role="tablist"
            ariaLabel={L("视图切换", "Switch view")}
            size="md"
            itemClassName="h-11 sm:h-8"
            value={mobilePane}
            onChange={setMobilePane}
            options={[
              {
                value: 'config' as const,
                label: (
                  <>
                    <Regex size={13} />
                    <span>{L("规则配置", "Rule Setup")}</span>
                  </>
                )
              },
              {
                value: 'preview' as const,
                label: (
                  <>
                    <MessagesSquare size={13} />
                    <span>{L("消息预览与补偿", "Preview & Backfill")}</span>
                    {hasValidActiveRegex && (
                      <span
                        key={visibleMatchedCount}
                        className={`ui-regex-count-pop rounded-full px-1.5 py-0.5 text-[10px] font-semibold tabular-nums ${
                          visibleMatchedCount > 0 ? 'bg-amber-100 text-amber-800' : 'bg-zinc-200 text-zinc-600'
                        }`}
                      >
                        {visibleMatchedCount}
                      </span>
                    )}
                  </>
                )
              }
            ]}
          />
        </div>

        {/* 主体双栏工作台 */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* 左栏：规则配置区（更宽敞的阅读与编辑空间，收起右侧预览时支持全宽居中） */}
          <aside
            className={`${
              mobilePane === 'config' ? 'flex' : 'hidden lg:flex'
            } min-h-0 w-full flex-col border-zinc-200/80 bg-zinc-50/40 ${
              previewCollapsed
                ? 'flex-1'
                : embedded
                  ? 'shrink-0 lg:w-[55%] lg:min-w-[440px] lg:max-w-[660px] lg:border-r'
                  : 'shrink-0 lg:w-[54%] lg:min-w-[500px] lg:max-w-[700px] lg:border-r'
            }`}
          >
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3.5 py-3.5 sm:px-5 sm:py-4">
              <div data-settings-field="lark-regex-editor" className={`space-y-4 ${previewCollapsed ? 'mx-auto max-w-[820px]' : ''}`}>
              {/* 若尚未配置任何飞书机器人 */}
              {!larkConfig.isLoading && bots.length === 0 ? (
                <div className="rounded-2xl border border-zinc-200 bg-white p-6 text-center shadow-sm">
                  <div className="mx-auto grid h-11 w-11 place-items-center rounded-2xl bg-zinc-100 text-zinc-600">
                    <Bot size={20} />
                  </div>
                  <h3 className="mt-3 text-[14px] font-semibold text-zinc-900">{L("还没有配置飞书机器人", "No Lark Bots Configured")}</h3>
                  <p className="mt-1 text-[12px] leading-5 text-zinc-500">
                    {L("群聊正则唤起会复用机器人的凭证、默认 Agent、模型与安全门禁配置。请先添加一个飞书机器人。", "Group regex triggers reuse your bot's credentials, default Agent, model, and safety gates. Add a Lark bot first.")}
                  </p>
                  <button
                    type="button"
                    onClick={() => openBotSetupTarget(undefined, 1)}
                    className="mt-4 inline-flex h-11 items-center gap-1.5 rounded-xl bg-zinc-900 px-5 text-[13px] font-medium text-white transition-opacity hover:opacity-90 sm:h-9 sm:rounded-lg sm:px-4 sm:text-[12px]"
                  >
                    {L("前往飞书设置", "Go to Lark Settings")}
                  </button>
                </div>
              ) : (
                <>
                  {/* 第 1 步：选择机器人与目标群聊 */}
                  <section className="rounded-2xl border border-zinc-200/90 bg-white p-3.5 shadow-[0_1px_2px_rgba(24,24,27,.03)]">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-zinc-900 text-[11px] font-semibold text-white">1</span>
                        <h3 className="text-[13px] font-semibold text-zinc-900">{L("选择机器人与所在群聊", "Bot & Group")}</h3>
                      </div>
                      <label className="flex items-center gap-1.5 text-[11px] font-medium text-zinc-600">
                        <span>{enabled ? L("监听启用", "Enabled") : L("已暂停", "Paused")}</span>
                        <Switch size="small" className="shrink-0" checked={enabled} onChange={setEnabled} />
                      </label>
                    </div>

                    <div className="mt-3 space-y-3">
                      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                        <label className="block">
                          <span className="text-[11px] font-medium text-zinc-600">{L("规则名称", "Rule Name")}</span>
                          <input
                            type="text"
                            value={ruleName}
                            onChange={event => setRuleName(event.target.value)}
                            placeholder={resolvedChatName ? L(`${resolvedChatName} 告警监听`, `${resolvedChatName} Alert Watch`) : L("例如：核心交易群 P0 告警排查", "e.g., Checkout Group P0 Alert Triage")}
                            className="ui-field mt-1 h-11 w-full rounded-xl border border-zinc-300 bg-white px-3 text-[16px] text-zinc-900 placeholder:text-zinc-400 sm:h-9 sm:rounded-lg sm:text-[12px]"
                          />
                        </label>

                        <div ref={botFieldRef} data-validation-field="lark-regex-bot">
                          <span className="text-[11px] font-medium text-zinc-600">
                            {L("飞书机器人", "Lark Bot")}
                            <RequiredMark />
                          </span>
                          <div className={`mt-1 rounded-xl ${validationIssue?.field === 'bot' ? 'ui-regex-field-error-flash ring-2 ring-red-200' : ''}`}>
                            <CompactSelect
                              size="sm"
                              popupWidth={380}
                              options={botOptions}
                              value={botId}
                              placeholder={L("选择飞书机器人", "Select Lark bot")}
                              disabledText={L("暂无可用机器人", "No bots available")}
                              onChange={nextBotId => {
                                setBotId(nextBotId);
                                setChatId('');
                                setChatName('');
                                setChatSearch('');
                                setAllowedSenderIds([]);
                                setAllowedSenderNames({});
                                setAllowedMemberPickerOpen(false);
                                setIgnoredSenderIds([]);
                                setIgnoredSenderNames({});
                                setMemberPickerOpen(false);
                                setSelectedMessageIds(new Set());
                                setLocalBackfillResults({});
                                if (validationIssue?.field === 'bot') setValidationIssue(null);
                              }}
                            />
                          </div>
                          {validationIssue?.field === 'bot' && <InlineFieldError message={validationIssue.message}/>}
                        </div>
                      </div>
                      {selectedBot && !selectedBot.setupComplete && (
                        <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50/80 px-2.5 py-2 text-[11px] leading-4 text-amber-800">
                          <AlertTriangle size={13} className="mt-0.5 shrink-0" />
                          <div className="min-w-0 flex-1">
                            {L("该机器人尚未配置默认 Agent，发起轮次前需先完成配置。", "This bot needs a default Agent before it can run turns.")}
                            <button
                              type="button"
                              data-testid="lark-regex-fix-bot-btn"
                              onClick={() => openBotSetupTarget(selectedBot.appId, 2)}
                              className="ml-1 font-semibold underline underline-offset-2"
                            >
                              {L("去完善", "Configure")}
                            </button>
                          </div>
                        </div>
                      )}
                      {selectedBot && selectedBot.setupComplete && (
                        <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-zinc-400">
                          <span>Agent: <strong className="font-medium text-zinc-600">{selectedBot.defaultAgentId}</strong></span>
                          {selectedBot.defaultModel && <span>{L("· 模型:", "· Model:")} {selectedBot.defaultModel}</span>}
                          <span>· {selectedBot.quietReply ? L("静默文本回复", "Quiet Text Reply") : L("Trace 流式卡片", "Live Trace Card")}</span>
                        </p>
                      )}

                      {/* 群聊选择器（带骨架、搜索与刷新） */}
                      <div ref={chatFieldRef} data-validation-field="lark-regex-chat">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] font-medium text-zinc-600">
                            {L("机器人所在群聊", "Target Group")}
                            <RequiredMark />
                            {chats.length > 0 && <span className="ml-1 font-normal text-zinc-400">({chats.length})</span>}
                          </span>
                          {botId && (
                            <HoverTooltip content={L("刷新机器人所在群聊列表", "Refresh bot groups")}>
                              <button
                                type="button"
                                disabled={chatsQuery.isFetching}
                                onClick={() => {
                                  void api.larkBotChats(botId, { all: true, refresh: true })
                                    .then(data => qc.setQueryData(['lark-bot-chats', botId], data))
                                    .catch(() => void chatsQuery.refetch());
                                }}
                                aria-label={L("刷新群聊列表", "Refresh groups")}
                                className="inline-flex h-9 items-center gap-1 rounded-lg px-2.5 text-[12px] text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-40 sm:h-6 sm:rounded-md sm:px-1.5 sm:text-[11px]"
                              >
                                <RefreshCw size={12} className={`${chatsQuery.isFetching ? 'animate-spin' : ''} sm:h-[11px] sm:w-[11px]`} />
                                <span>{L("刷新", "Refresh")}</span>
                              </button>
                            </HoverTooltip>
                          )}
                        </div>

                        <div
                          data-pulse={validationPulseKey}
                          className={`mt-1 overflow-hidden rounded-xl border bg-white ${
                            validationIssue?.field === 'chat'
                              ? 'ui-regex-field-error-flash border-red-400 ring-2 ring-red-100'
                              : 'border-zinc-200'
                          }`}
                        >
                          <div className="flex items-center gap-2 border-b border-zinc-100 bg-zinc-50/70 px-2.5 py-1.5">
                            <Search size={14} className="shrink-0 text-zinc-400 sm:h-3 sm:w-3" />
                            <input
                              ref={chatSearchInputRef}
                              type="text"
                              value={chatSearch}
                              onChange={event => setChatSearch(event.target.value)}
                              placeholder={L("搜索群名称或 oc_ 群聊 ID…", "Search group name or oc_ ID…")}
                              className="h-9 min-w-0 flex-1 bg-transparent text-[16px] text-zinc-800 placeholder:text-zinc-400 sm:h-6 sm:text-[12px]"
                            />
                            {chatSearch && (
                              <button
                                type="button"
                                aria-label={L("清空群搜索", "Clear group search")}
                                onClick={() => setChatSearch('')}
                                className="grid h-9 w-9 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-200/70 hover:text-zinc-700 sm:h-5 sm:w-5 sm:rounded"
                              >
                                <X size={14} className="sm:h-[11px] sm:w-[11px]" />
                              </button>
                            )}
                          </div>

                          <div className="max-h-[168px] overflow-y-auto p-1.5">
                            {chatsQuery.isLoading ? (
                              <div className="space-y-1.5 p-1">
                                {[0, 1, 2].map(idx => (
                                  <div key={idx} className="flex items-center gap-2.5 px-1.5 py-1.5">
                                    <div className="ui-skeleton h-7 w-7 shrink-0 rounded-full bg-zinc-200/80" />
                                    <div className="min-w-0 flex-1 space-y-1">
                                      <div className="ui-skeleton h-3 w-32 rounded bg-zinc-200/80" />
                                      <div className="ui-skeleton h-2.5 w-24 rounded bg-zinc-200/60" />
                                    </div>
                                  </div>
                                ))}
                              </div>
                            ) : chatsQuery.isError ? (
                              <div className="p-2.5 text-[11px] leading-5 text-red-600">
                                <p>{chatsQuery.error instanceof Error ? chatsQuery.error.message : L("读取机器人所在群聊失败", "Failed to load bot groups")}</p>
                                <button
                                  type="button"
                                  onClick={() => void chatsQuery.refetch()}
                                  className="mt-1.5 inline-flex items-center gap-1 rounded-md border border-red-200 bg-red-50 px-2 py-0.5 text-[11px] font-medium text-red-700 hover:bg-red-100"
                                >
                                  <RefreshCw size={10} />{L("重试", "Retry")}
                                </button>
                              </div>
                            ) : filteredChats.length > 0 ? (
                              filteredChats.map(chat => {
                                const active = chat.chatId === chatId;
                                return (
                                  <button
                                    key={chat.chatId}
                                    type="button"
                                    onClick={() => {
                                      setChatId(chat.chatId);
                                      setChatName(chat.name);
                                      setSelectedMessageIds(new Set());
                                      setLocalBackfillResults({});
                                      if (validationIssue?.field === 'chat') setValidationIssue(null);
                                    }}
                                    className={`flex min-h-[48px] w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors sm:min-h-0 sm:rounded-lg sm:px-2 sm:py-1.5 ${
                                      active ? 'bg-zinc-100 text-zinc-900' : 'text-zinc-700 hover:bg-zinc-50'
                                    }`}
                                  >
                                    <CircleAvatar name={chat.name} src={chat.avatar} size={26} />
                                    <div className="min-w-0 flex-1">
                                      <div className="flex items-center gap-1.5">
                                        <span className="truncate text-[12px] font-medium">{chat.name}</span>
                                        {chat.chatMode === 'topic' && (
                                          <span className="shrink-0 rounded bg-sky-50 px-1 py-0.2 text-[9px] font-medium text-sky-700">{L("话题群", "Topic Group")}</span>
                                        )}
                                      </div>
                                      <p className="truncate font-mono text-[10px] text-zinc-400">
                                        {chat.description ? `${chat.description} · ` : ''}{chat.chatId}
                                      </p>
                                    </div>
                                    <span
                                      className={`grid h-4 w-4 shrink-0 place-items-center rounded-full border transition-colors ${
                                        active ? 'border-zinc-900 bg-zinc-900 text-white' : 'border-zinc-300 text-transparent'
                                      }`}
                                    >
                                      <Check size={10} />
                                    </span>
                                  </button>
                                );
                              })
                            ) : (
                              <div className="px-3 py-5 text-center text-[11px] text-zinc-400">
                                {chatSearch ? L("没有匹配的群聊", "No matching groups") : L("该机器人暂未加入任何群聊，请先将机器人拉入目标飞书群", "Bot has not joined any groups yet — add it to a Lark group first")}
                              </div>
                            )}
                          </div>
                        </div>
                        {validationIssue?.field === 'chat' && (
                          <InlineFieldError message={validationIssue.message} />
                        )}
                      </div>
                    </div>
                  </section>

                  {/* 第 1 步下方友好提醒条：机器人已启用白名单且规则仍为「同步机器人白名单」时外露提示 + 一键切换 */}
                  {selectedBot && botAllowlistStatus.restricted && senderPolicy === 'bot_allowlist' && (
                    <div
                      data-testid="lark-regex-allowlist-warning"
                      className="rounded-2xl border border-amber-200 bg-amber-50/85 px-3.5 py-3 text-[11.5px] leading-5 text-amber-900 shadow-[0_1px_2px_rgba(24,24,27,.03)]"
                    >
                      <div className="flex items-start gap-2">
                        <ShieldAlert size={15} className="mt-0.5 shrink-0 text-amber-700" />
                        <div className="min-w-0 flex-1">
                          <p className="font-semibold text-amber-900">
                            {L(
                              `机器人「${selectedBot.name}」已启用白名单（${botAllowlistStatus.statusText}），公群普通成员不会触发本规则`,
                              `Bot "${selectedBot.name}" enforces an allowlist (${botAllowlistStatus.statusText}); other group members will not trigger this rule`
                            )}
                          </p>
                          <p className="mt-0.5 text-[11px] leading-4 text-amber-800">
                            {L(
                              '不在白名单内的群成员消息命中正则时将被静默跳过（不贴表情、不发拒绝卡片）。若该规则用于公共群自动监听，可一键调整触发发送人策略（高危门禁与卡片按钮仍严格受机器人白名单保护）：',
                              'Matching messages from non-allowlisted members are silently skipped (no reaction, no rejection card). For public groups, switch sender policy below while keeping high-risk gates and card actions protected:'
                            )}
                          </p>
                          <div className="mt-2 flex flex-wrap items-center gap-1.5">
                            <button
                              type="button"
                              data-testid="lark-regex-quick-all-members"
                              onClick={() => {
                                setSenderPolicy('all_members');
                                setRateLimitEnabled(true);
                                if (rateLimitMaxPerMinute <= 0) setRateLimitMaxPerMinute(DEFAULT_ALL_MEMBERS_RATE_LIMIT_MAX);
                                if (validationIssue?.field === 'allowedMembers') setValidationIssue(null);
                                window.requestAnimationFrame(() => {
                                  senderPolicySectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                                });
                              }}
                              className="ui-press inline-flex h-9 items-center gap-1 rounded-xl bg-zinc-900 px-3 text-[12px] font-medium text-white transition-colors hover:bg-zinc-800 sm:h-7 sm:rounded-lg sm:px-2.5 sm:text-[11px]"
                            >
                              <Users size={12} />
                              <span>{L("一键切为全群人类成员", "Switch to All Human Members")}</span>
                            </button>
                            <button
                              type="button"
                              data-testid="lark-regex-quick-specific-members"
                              onClick={() => {
                                setSenderPolicy('specific_members');
                                setAllowedMemberPickerOpen(true);
                                window.requestAnimationFrame(() => {
                                  allowedMembersBoxRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                                });
                              }}
                              className="ui-press inline-flex h-9 items-center gap-1 rounded-xl border border-amber-300 bg-white px-3 text-[12px] font-medium text-amber-900 transition-colors hover:bg-amber-50 sm:h-7 sm:rounded-lg sm:px-2.5 sm:text-[11px]"
                            >
                              <UserCheck size={12} />
                              <span>{L("改选指定群成员", "Pick Specific Members")}</span>
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* 第 2 步：规则独立三态发送人策略（与机器人操作人白名单解耦 + 全群轻量防刷限流） */}
                  <section
                    ref={senderPolicySectionRef}
                    data-testid="lark-regex-sender-policy-section"
                    className="rounded-2xl border border-zinc-200/90 bg-white p-3.5 shadow-[0_1px_2px_rgba(24,24,27,.03)]"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-zinc-900 text-[11px] font-semibold text-white">2</span>
                        <h3 className="text-[13px] font-semibold text-zinc-900">
                          {L("触发发送人策略", "Sender Access Policy")}
                        </h3>
                      </div>
                      <span className="inline-flex items-center gap-1 rounded-full bg-zinc-100 px-2 py-0.5 text-[10px] font-medium text-zinc-600">
                        <ShieldCheck size={10} />
                        <span>{L("未授权消息静默跳过", "Silent skip on unauthorized")}</span>
                      </span>
                    </div>

                    <div
                      role="radiogroup"
                      aria-label={L("触发发送人策略", "Sender Access Policy")}
                      data-testid="lark-regex-sender-policy"
                      className="mt-2.5 space-y-2"
                    >
                      {([
                        {
                          value: 'bot_allowlist' as const,
                          title: botAllowlistStatus.syncOptionTitle,
                          desc: L(
                            '沿用所选机器人的操作人白名单；未授权群消息命中正则时静默跳过，不贴确认表情、不发送拒绝卡片。',
                            'Uses the selected bot allowlist; unauthorized group matches are silently skipped with no reaction or rejection card.'
                          ),
                          icon: ShieldCheck
                        },
                        {
                          value: 'all_members' as const,
                          title: L('全群人类成员', 'All Human Members'),
                          desc: L(
                            '群内任意人类成员命中即唤起；仅放行本规则触发，高危门禁、卡片按钮与机器人互回仍严格隔离。',
                            'Any human member can trigger this rule; high-risk gates, card buttons, and bot senders stay strictly isolated.'
                          ),
                          icon: Users
                        },
                        {
                          value: 'specific_members' as const,
                          title: L('仅指定群成员', 'Specific Group Members'),
                          desc: L(
                            '仅下方名单内的群成员可触发本规则；高级设置中的「忽略指定成员」黑名单优先级更高。',
                            'Only members listed below can trigger this rule; excluded members in Ignore list still take precedence.'
                          ),
                          icon: UserCheck
                        }
                      ]).map(option => {
                        const active = senderPolicy === option.value;
                        const Icon = option.icon;
                        return (
                          <button
                            key={option.value}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            data-testid={`lark-regex-sender-policy-${option.value}`}
                            onClick={() => {
                              setSenderPolicy(option.value);
                              if (option.value !== 'specific_members' && validationIssue?.field === 'allowedMembers') {
                                setValidationIssue(null);
                              }
                              if (option.value === 'specific_members' && allowedSenderIds.length === 0) {
                                setAllowedMemberPickerOpen(true);
                              }
                            }}
                            className={`flex w-full items-start gap-2.5 rounded-xl border p-2.5 text-left transition-all ${
                              active
                                ? 'border-zinc-900 bg-zinc-900 text-white shadow-sm'
                                : 'border-zinc-200 bg-zinc-50/60 text-zinc-700 hover:border-zinc-300 hover:bg-white'
                            }`}
                          >
                            <span
                              className={`mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full border ${
                                active ? 'border-white/40 bg-white/15 text-white' : 'border-zinc-300 text-transparent'
                              }`}
                            >
                              <Check size={9} />
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5 text-[12px] font-semibold">
                                <Icon size={13} className="shrink-0" />
                                <span className="break-words">{option.title}</span>
                              </div>
                              <p className={`mt-0.5 text-[10.5px] leading-4 ${active ? 'text-zinc-300' : 'text-zinc-500'}`}>
                                {option.desc}
                              </p>
                            </div>
                          </button>
                        );
                      })}
                    </div>

                    {/* 全群人类成员：开箱可用的轻量滑动窗口防刷限流 + 高危门禁零提权说明 */}
                    {senderPolicy === 'all_members' && (
                      <div
                        data-testid="lark-regex-rate-limit"
                        className="mt-2.5 space-y-2 rounded-xl border border-zinc-200/80 bg-zinc-50/70 p-2.5"
                      >
                        <div className="flex items-center justify-between gap-3">
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-zinc-800">
                              <Gauge size={13} className="shrink-0 text-zinc-500" />
                              <span>{L("全群防刷滑动窗口限流", "Public Group Sliding-Window Rate Limit")}</span>
                            </div>
                            <p className="mt-0.5 text-[10.5px] leading-4 text-zinc-500">
                              {L(
                                "限制单条规则每分钟最多自动唤起次数，超出后静默跳过并记录诊断日志。",
                                "Caps triggers per minute for this rule; excess matches are silently skipped and logged."
                              )}
                            </p>
                          </div>
                          <Switch
                            size="small"
                            className="shrink-0"
                            checked={rateLimitEnabled}
                            onChange={checked => {
                              setRateLimitEnabled(checked);
                              if (checked && rateLimitMaxPerMinute <= 0) {
                                setRateLimitMaxPerMinute(DEFAULT_ALL_MEMBERS_RATE_LIMIT_MAX);
                              }
                            }}
                          />
                        </div>

                        {rateLimitEnabled && (
                          <div className="flex flex-wrap items-center gap-2 pt-0.5">
                            <label className="inline-flex items-center gap-1.5 text-[11px] font-medium text-zinc-700">
                              <span>{L("每分钟上限", "Max / min")}</span>
                              <input
                                type="number"
                                min={1}
                                max={MAX_REGEX_RATE_LIMIT_PER_MINUTE}
                                value={rateLimitMaxPerMinute}
                                data-testid="lark-regex-rate-limit-input"
                                onChange={event => {
                                  const next = Math.floor(Number(event.target.value));
                                  setRateLimitMaxPerMinute(
                                    Number.isFinite(next)
                                      ? Math.min(MAX_REGEX_RATE_LIMIT_PER_MINUTE, Math.max(1, next))
                                      : DEFAULT_ALL_MEMBERS_RATE_LIMIT_MAX
                                  );
                                }}
                                className="ui-field h-9 w-20 rounded-lg border border-zinc-300 bg-white px-2.5 text-center font-mono text-[13px] tabular-nums text-zinc-900 sm:h-7 sm:text-[12px]"
                              />
                              <span className="text-zinc-500">{L("次 / 60 秒", "hits / 60s")}</span>
                            </label>
                            <div className="flex flex-wrap items-center gap-1">
                              {[5, 10, 20, 30].map(preset => {
                                const active = rateLimitMaxPerMinute === preset;
                                return (
                                  <button
                                    key={preset}
                                    type="button"
                                    onClick={() => setRateLimitMaxPerMinute(preset)}
                                    className={`inline-flex h-7 items-center rounded-md border px-2 text-[11px] font-medium tabular-nums transition-colors ${
                                      active
                                        ? 'border-zinc-900 bg-zinc-900 text-white'
                                        : 'border-zinc-200 bg-white text-zinc-600 hover:border-zinc-300 hover:text-zinc-900'
                                    }`}
                                  >
                                    {preset}
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        )}

                        {selectedBot?.gateEnabled && (
                          <div className="flex items-start gap-1.5 rounded-lg border border-emerald-200/80 bg-emerald-50/70 px-2.5 py-1.5 text-[10.5px] leading-4 text-emerald-800">
                            <ShieldCheck size={12} className="mt-0.5 shrink-0" />
                            <span>
                              {L(
                                "高危门禁零提权保障：该机器人已开启高危门禁，不在白名单内的群成员触发会话后仍严格受高危门禁拦截。",
                                "Zero privilege escalation: this bot's high-risk gate remains strictly enforced for non-allowlisted members."
                              )}
                            </span>
                          </div>
                        )}
                      </div>
                    )}

                    {/* 仅指定群成员：直接外露标 * 的群成员 open_id 多选器 */}
                    {senderPolicy === 'specific_members' && (
                      <div className="mt-2.5" data-validation-field="lark-regex-allowed-members">
                        <LarkGroupMemberPicker
                          tone="allow"
                          title={L("允许触发的群成员", "Allowed Group Members")}
                          description={L(
                            "仅列表内的群成员消息命中正则时会自动唤起（按飞书 open_id 稳定匹配；高危门禁仍以机器人白名单为准）。",
                            "Only messages from listed members trigger this rule (matched by Lark open_id; high-risk gates still follow bot allowlist)."
                          )}
                          required
                          invalid={validationIssue?.field === 'allowedMembers'}
                          errorMessage={validationIssue?.field === 'allowedMembers' ? validationIssue.message : undefined}
                          pulseKey={validationPulseKey}
                          selectedIds={allowedSenderIds}
                          memberNameById={memberNameById}
                          memberDirectory={memberDirectory}
                          chatId={chatId}
                          membersLoading={membersQuery.isLoading}
                          membersError={membersQuery.isError}
                          open={allowedMemberPickerOpen}
                          onToggleOpen={() => setAllowedMemberPickerOpen(prev => !prev)}
                          onToggleMember={toggleAllowedMember}
                          onClear={() => {
                            setAllowedSenderIds([]);
                            setAllowedSenderNames({});
                          }}
                          onAddManual={addManualAllowedMember}
                          testId="lark-regex-allowed-members"
                          pickerToggleTestId="lark-regex-allowed-members-toggle"
                          containerRef={allowedMembersBoxRef}
                          inputRef={allowedMemberInputRef}
                        />
                      </div>
                    )}
                  </section>

                  {/* 第 3 步：正则表达式 + AI 生成正则 */}
                  <section data-validation-field="lark-regex-pattern" className="rounded-2xl border border-zinc-200/90 bg-white p-3.5 shadow-[0_1px_2px_rgba(24,24,27,.03)]">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-zinc-900 text-[11px] font-semibold text-white">3</span>
                        <h3 className="text-[13px] font-semibold text-zinc-900">
                          {L("匹配正则表达式", "Match Regex")}
                          <RequiredMark />
                        </h3>
                      </div>
                      <AiTextAssistControl
                        mode="regex_generate"
                        value={pattern}
                        onChange={nextPattern => {
                          setPattern(nextPattern);
                          if (!nextPattern.trim()) setAiRegexExplanation(undefined);
                        }}
                        label={L("AI 生成正则", "AI Regex")}
                        ariaLabel={L("AI 生成正则表达式", "Generate Regex with AI")}
                        tooltip={L("用自然语言描述目标消息，AI 自动生成安全正则", "Describe target messages in plain text and AI generates a ReDoS-safe regex")}
                        unconfiguredTooltip={LLM_UNCONFIGURED_TOOLTIP}
                        instructionPlaceholder={L("例如：匹配包含 P0/P1 告警、5xx 或线上报错的消息", "e.g., Match messages mentioning P0/P1 alerts, 5xx errors, or outages")}
                        quickPrompts={DEFAULT_REGEX_QUICK_PROMPTS}
                        resetKey={selectedRuleId ?? 'new'}
                        onFlash={regexFlash.triggerFlash}
                        context={() => ({
                          field: L("飞书群聊正则监听表达式", "Lark group regex trigger pattern"),
                          purpose: L("匹配需要自动唤起飞书机器人的群聊消息，避免灾难性回溯（ReDoS）", "Matches group messages to auto-trigger the bot (ReDoS-safe)"),
                          ...(resolvedChatName ? { groupName: resolvedChatName } : {}),
                          ...(botSummaryForAi ? { botContext: botSummaryForAi } : {}),
                          ...(sampleMessagesForAi.length ? { sampleMessages: sampleMessagesForAi } : {})
                        })}
                        onResult={result => {
                          prevFlagsStackRef.current.push(flags);
                          if (result.flags !== undefined) {
                            setFlags(normalizeRegexFlagSet(result.flags || 'i'));
                          }
                          if (result.explanation?.trim()) {
                            setAiRegexExplanation(result.explanation.trim());
                          }
                        }}
                        onUndo={previousPattern => {
                          setPattern(previousPattern);
                          const prevFlags = prevFlagsStackRef.current.pop();
                          if (prevFlags !== undefined) setFlags(prevFlags);
                          setAiRegexExplanation(undefined);
                        }}
                        testId="lark-regex-ai-generate"
                      />
                    </div>

                    {/* /pattern/flags 胶囊输入框 */}
                    <div
                      ref={patternFieldRef}
                      data-pulse={validationPulseKey}
                      className={`ui-field-within mt-2.5 flex items-center gap-1 rounded-xl border bg-white px-2.5 py-1.5 transition-colors ${
                        validationIssue?.field === 'pattern' || (!previewState.valid && pattern.trim())
                          ? 'ui-regex-field-error-flash border-red-400 ring-2 ring-red-100'
                          : 'border-zinc-300'
                      } ${regexFlash.flashClass}`}
                    >
                      <span className="select-none font-mono text-[14px] text-zinc-400">/</span>
                      <input
                        ref={patternInputRef}
                        type="text"
                        value={pattern}
                        onChange={event => {
                          setPattern(event.target.value);
                          setAiRegexExplanation(undefined);
                          if (validationIssue?.field === 'pattern' && event.target.value.trim()) {
                            setValidationIssue(null);
                          }
                        }}
                        placeholder={L("(?:P[01]|告警|报错|502|OOM)", "(?:P[01]|alert|error|502|OOM)")}
                        aria-label={L("正则表达式", "Regular expression")}
                        aria-invalid={!previewState.valid && Boolean(pattern.trim())}
                        className="min-w-0 flex-1 bg-transparent font-mono text-[12px] text-zinc-900 placeholder:text-zinc-400"
                      />
                      <span className="select-none font-mono text-[14px] text-zinc-400">/</span>
                      <div className="flex shrink-0 items-center gap-1 pl-0.5 sm:gap-0.5">
                        {FLAG_OPTIONS.map(option => {
                          const active = flags.includes(option.flag);
                          return (
                            <HoverTooltip key={option.flag} content={option.tip}>
                              <button
                                type="button"
                                aria-pressed={active}
                                onClick={() => setFlags(current => toggleRegexFlag(current, option.flag))}
                                className={`grid h-10 w-9 place-items-center rounded-lg font-mono text-[13px] font-semibold transition-colors sm:h-6 sm:w-6 sm:rounded-md sm:text-[11px] ${
                                  active
                                    ? 'bg-zinc-900 text-white'
                                    : 'bg-zinc-100 text-zinc-500 hover:bg-zinc-200 hover:text-zinc-800'
                                }`}
                              >
                                {option.label}
                              </button>
                            </HoverTooltip>
                          );
                        })}
                      </div>
                    </div>

                    {/* 实时校验状态 / AI 生成说明 */}
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5 text-[11px]">
                        {previewState.loading ? (
                          <span className="inline-flex items-center gap-1 text-zinc-500">
                            <LoaderCircle size={11} className="animate-spin" />
                            <span>{L("正在校验并预匹配…", "Validating & previewing…")}</span>
                          </span>
                        ) : !pattern.trim() ? (
                          validationIssue?.field === 'pattern' ? (
                            <span role="alert" className="inline-flex items-center gap-1 font-medium text-red-600">
                              <AlertTriangle size={12} className="shrink-0" />
                              <span>{validationIssue.message}</span>
                            </span>
                          ) : (
                            <span className="text-zinc-400">{L("输入正则后右侧将实时高亮命中消息", "Enter a regex to highlight matching messages on the right")}</span>
                          )
                        ) : !previewState.valid ? (
                          <span className="inline-flex items-center gap-1 font-medium text-red-600">
                            <AlertTriangle size={12} className="shrink-0" />
                            <span className="break-words">{previewState.error}</span>
                          </span>
                        ) : (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium ${
                                previewState.matchedCount > 0
                                  ? 'bg-emerald-50 text-emerald-700'
                                  : 'bg-zinc-100 text-zinc-600'
                              }`}
                            >
                              <CheckCircle2 size={11} />
                              <span>
                                {L("语法安全 ·", "Syntax valid ·")} {chatId ? L(`命中 ${previewState.matchedCount} / ${messages.length} 条`, `${previewState.matchedCount} / ${messages.length} matched`) : L("选择群聊即可预览命中", "Select a group to preview matches")}
                              </span>
                            </span>
                            {chatId && senderPolicyDiagnostics.blockedCount > 0 && (
                              <span
                                data-testid="lark-regex-blocked-count-badge"
                                className="inline-flex items-center gap-1 rounded-full border border-red-200 bg-red-50 px-2 py-0.5 font-medium text-red-700"
                              >
                                <ShieldAlert size={11} />
                                <span>
                                  {L(
                                    `${senderPolicyDiagnostics.blockedCount} 条将被发送人策略拦截`,
                                    `${senderPolicyDiagnostics.blockedCount} blocked by sender policy`
                                  )}
                                </span>
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    </div>

                    {aiRegexExplanation && (
                      <div className="mt-2 flex items-start gap-1.5 rounded-xl border border-sky-200/80 bg-sky-50/70 px-2.5 py-2 text-[11px] leading-4 text-sky-900">
                        <Sparkles size={12} className="mt-0.5 shrink-0 text-sky-600" />
                        <span className="min-w-0 flex-1">{aiRegexExplanation}</span>
                      </div>
                    )}
                  </section>

                  {/* 第 4 步：唤起模式（话题内 vs 主线程） */}
                  <section className="rounded-2xl border border-zinc-200/90 bg-white p-3.5 shadow-[0_1px_2px_rgba(24,24,27,.03)]">
                    <div className="flex items-center gap-2">
                      <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-zinc-900 text-[11px] font-semibold text-white">4</span>
                      <h3 className="text-[13px] font-semibold text-zinc-900">{L("唤起模式", "Reply Mode")}</h3>
                    </div>

                    <div
                      role="radiogroup"
                      aria-label={L("唤起模式", "Reply Mode")}
                      className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2"
                    >
                      {([
                        {
                          value: 'thread' as const,
                          title: L("话题内唤起", "Thread Reply"),
                          desc: L("reply_in_thread 回复原消息，形成独立话题不刷屏", "Reply in thread under the matched message to avoid group noise"),
                          icon: CornerDownRight
                        },
                        {
                          value: 'main' as const,
                          title: L("主线程唤起", "Main Thread"),
                          desc: L("在群主线程直接回复并引用定位原消息", "Reply directly in the main group thread quoting the message"),
                          icon: MessageSquare
                        }
                      ]).map(option => {
                        const active = replyMode === option.value;
                        const Icon = option.icon;
                        return (
                          <button
                            key={option.value}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            onClick={() => setReplyMode(option.value)}
                            className={`flex flex-col items-start rounded-xl border p-2.5 text-left transition-all ${
                              active
                                ? 'border-zinc-900 bg-zinc-900 text-white shadow-sm'
                                : 'border-zinc-200 bg-zinc-50/60 text-zinc-700 hover:border-zinc-300 hover:bg-white'
                            }`}
                          >
                            <div className="flex w-full items-center justify-between gap-1.5">
                              <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold">
                                <Icon size={13} />
                                {option.title}
                              </span>
                              <span
                                className={`grid h-4 w-4 place-items-center rounded-full border ${
                                  active ? 'border-white/40 bg-white/15 text-white' : 'border-zinc-300 text-transparent'
                                }`}
                              >
                                <Check size={9} />
                              </span>
                            </div>
                            <p className={`mt-1 text-[10px] leading-4 ${active ? 'text-zinc-300' : 'text-zinc-500'}`}>
                              {option.desc}
                            </p>
                          </button>
                        );
                      })}
                    </div>
                  </section>

                  {/* 第 5 步：预输入 Prompt 模板 + 变量芯片 + AI 写/优化 Prompt */}
                  <section className="rounded-2xl border border-zinc-200/90 bg-white p-3.5 shadow-[0_1px_2px_rgba(24,24,27,.03)]">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-zinc-900 text-[11px] font-semibold text-white">5</span>
                        <h3 className="text-[13px] font-semibold text-zinc-900">{L("预输入 Prompt 模板", "Pre-injected Prompt Template")}</h3>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <HoverTooltip content={L("在大号弹窗中专注编写与预览长 Prompt 模板", "Open a large focused modal editor for long prompt templates")}>
                          <button
                            type="button"
                            onClick={() => setPromptModalOpen(true)}
                            data-testid="lark-regex-expand-prompt"
                            className="inline-flex h-9 items-center gap-1 rounded-xl border border-zinc-200 bg-white px-3 text-[12px] font-medium text-zinc-600 transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900 sm:h-7 sm:rounded-lg sm:px-2 sm:text-[11px]"
                          >
                            <Maximize2 size={12} className="sm:h-[11px] sm:w-[11px]" />
                            <span>{L("放大编辑", "Expand")}</span>
                          </button>
                        </HoverTooltip>
                        <AiTextAssistControl
                          mode={promptTemplate.trim() ? 'prompt_optimize' : 'prompt_write'}
                          value={promptTemplate}
                          onChange={nextPrompt => setPromptTemplate(nextPrompt)}
                          label={promptTemplate.trim() ? L("AI 优化 Prompt", "AI Refine") : L("AI 写 Prompt", "AI Draft")}
                          ariaLabel={L("AI 编写或优化预输入 Prompt", "Draft or refine prompt with AI")}
                          tooltip={L("结合所在群聊、正则规则与变量生成或润色预输入指令", "Generate or polish instructions using group, regex, and variable context")}
                          unconfiguredTooltip={LLM_UNCONFIGURED_TOOLTIP}
                          instructionPlaceholder={L("例如：收到 P0 告警时要求先给根因假设再给止血命令", "e.g., For P0 alerts, list root-cause hypotheses before mitigation steps")}
                          resetKey={selectedRuleId ?? 'new'}
                          onFlash={promptFlash.triggerFlash}
                          context={() => ({
                            field: L("飞书群聊正则唤起预输入 Prompt", "Lark regex trigger prompt template"),
                            purpose: L("当飞书群消息命中正则表达式时，自动注入给 Agent 的任务指令模板", "Prompt template injected when a group message matches the regex"),
                            variables: variables.map(v => v.key),
                            ...(resolvedChatName ? { groupName: resolvedChatName } : {}),
                            ...(botSummaryForAi ? { botContext: botSummaryForAi } : {}),
                            extra: pattern.trim() ? L(`触发正则：/${pattern}/${flags}`, `Trigger regex: /${pattern}/${flags}`) : undefined
                          })}
                          testId="lark-regex-ai-prompt"
                        />
                      </div>
                    </div>

                    {/* 预置场景模板胶囊 */}
                    <div className="mt-2.5 flex flex-wrap gap-1.5">
                      {templates.map(template => {
                        const active = presetId === template.id;
                        return (
                          <HoverTooltip key={template.id} content={template.description}>
                            <button
                              type="button"
                              onClick={() => handleApplyTemplate(template)}
                              className={`inline-flex min-h-[38px] items-center gap-1 rounded-full border px-3 py-1 text-[12px] font-medium transition-all sm:min-h-0 sm:px-2.5 sm:text-[11px] ${
                                active
                                  ? 'border-zinc-900 bg-zinc-900 text-white shadow-sm'
                                  : 'border-zinc-200 bg-zinc-50 text-zinc-700 hover:border-zinc-300 hover:bg-white'
                              }`}
                            >
                              <span>{template.name}</span>
                            </button>
                          </HoverTooltip>
                        );
                      })}
                    </div>

                    {activePreset && activePreset.suggestedPattern && pattern.trim() !== activePreset.suggestedPattern && (
                      <div className="mt-2 flex items-center justify-between gap-2 rounded-lg bg-zinc-50 px-2.5 py-1.5 text-[11px] text-zinc-500">
                        <span className="truncate">
                          
                          {L("推荐正则：", "Suggested regex:")}<code className="font-mono text-zinc-700">/{activePreset.suggestedPattern}/{activePreset.suggestedFlags}</code>
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setPattern(activePreset.suggestedPattern);
                            setFlags(activePreset.suggestedFlags);
                            setReplyMode(activePreset.suggestedReplyMode);
                            regexFlash.triggerFlash();
                          }}
                          className="shrink-0 rounded-md bg-white px-2 py-0.5 text-[11px] font-medium text-zinc-800 shadow-sm ring-1 ring-zinc-200 transition-colors hover:bg-zinc-100"
                        >
                          
                          {L("套用推荐正则", "Apply Regex")}
                        </button>
                      </div>
                    )}

                    {/* Prompt 编辑区（更舒适的高度与字号） */}
                    <div className={`mt-2.5 overflow-hidden rounded-xl border border-zinc-300 bg-white ui-field-within ${promptFlash.flashClass}`}>
                      <textarea
                        ref={promptTextareaRef}
                        value={promptTemplate}
                        onChange={event => setPromptTemplate(event.target.value)}
                        rows={7}
                        placeholder={L("输入命中正则后发给 Agent 的预设指令，支持点击下方变量芯片插入群聊上下文…", "Enter instructions for the Agent on match; click variable chips below to insert context…")}
                        aria-label={L("预输入 Prompt 模板", "Pre-injected Prompt Template")}
                        className="block min-h-[148px] w-full resize-y bg-transparent px-3.5 py-2.5 text-[13px] leading-6 text-zinc-900 placeholder:text-zinc-400"
                      />
                      <div className="flex flex-wrap items-center gap-1.5 border-t border-zinc-100 bg-zinc-50/80 px-2.5 py-2 sm:gap-1">
                        <span className="mr-0.5 text-[11px] font-medium text-zinc-400 sm:text-[10px]">{L("插入变量：", "Insert variable:")}</span>
                        {variables.map(item => (
                          <HoverTooltip key={item.key} content={`${item.label}：${item.description}`}>
                            <button
                              type="button"
                              onClick={() => handleInsertVariable(item.token)}
                              className="inline-flex min-h-[36px] items-center rounded-lg border border-zinc-200/90 bg-white px-2.5 py-1 font-mono text-[11.5px] text-zinc-600 transition-colors hover:border-zinc-400 hover:text-zinc-900 active:scale-[.97] sm:min-h-0 sm:rounded-md sm:px-1.5 sm:py-0.5 sm:text-[10px]"
                            >
                              {item.token}
                            </button>
                          </HoverTooltip>
                        ))}
                      </div>
                    </div>

                    {/* 基础信息自动注入保障条 */}
                    <div className="mt-2.5 flex items-start gap-2 rounded-xl border border-zinc-200/80 bg-zinc-50/80 px-2.5 py-2 text-[11px] leading-4 text-zinc-500">
                      <Info size={13} className="mt-0.5 shrink-0 text-zinc-400" />
                      <span>
                        {L("除上方模板外，每次唤起都会", "In addition to this template, every trigger ")}<strong className="font-medium text-zinc-700">{L("自动附带基础上下文", "automatically includes base context")}</strong>{L("（所在群聊名称与 ID、所属机器人、触发规则、发送人、消息时间、原始消息及命中片段），同时完整复用该机器人的预注入 Prompt 与安全门禁。", " (group name/ID, bot, rule, sender, timestamp, full message, and matched text), plus the bot's prompt and safety gates.")}
                      </span>
                    </div>
                  </section>

                  {/* 折叠高级区 #1：发送人过滤与同话题触发策略 */}
                  <SettingsDisclosureSection
                    groupId="regex-filter-advanced"
                    icon={UserX}
                    title={L('高级过滤与同话题策略', 'Sender Filters & Same-Thread Policy')}
                    description={L('忽略机器人消息、排除指定群成员 open_id，并控制已唤起话题内后续消息的触发频率。', 'Ignore bot messages, exclude specific group members by open_id, and tune same-thread follow-up triggers.')}
                    customizedCount={filterAdvancedCustomizedCount}
                    summaryChips={[
                      ignoreBotMessages ? L('忽略机器人', 'Ignore bots') : L('允许机器人触发', 'Allow bots'),
                      ignoredSenderIds.length > 0 ? L(`忽略 ${ignoredSenderIds.length} 位成员`, `${ignoredSenderIds.length} ignored`) : L('未排除成员', 'No excluded members'),
                      threadTriggerPolicy === 'every_match' ? L('同话题每次命中触发', 'Trigger every match') : L('同话题仅首次触发', 'First match only')
                    ]}
                  >
                    <div className="space-y-3">
                      <div className="flex items-center justify-between gap-3 rounded-xl border border-zinc-200/80 bg-zinc-50/50 px-3 py-2.5">
                        <div className="min-w-0 flex-1">
                          <div className="text-[12px] font-medium text-zinc-800">{L("忽略其他机器人消息", "Ignore bot messages")}</div>
                          <p className="mt-0.5 text-[10.5px] leading-4 text-zinc-500">{L("默认开启：跳过其他机器人发送的消息，防止多个机器人互相触发死循环。", "On by default: skips messages from other bots to prevent infinite loops.")}</p>
                        </div>
                        <Switch size="small" className="shrink-0" checked={ignoreBotMessages} onChange={setIgnoreBotMessages} />
                      </div>

                      {/* 忽略指定用户（#34）：黑名单优先级高于放行策略 */}
                      <LarkGroupMemberPicker
                        tone="ignore"
                        title={L("忽略指定成员（黑名单优先）", "Ignore Specific Members (Takes Precedence)")}
                        description={L(
                          "被忽略成员发送的群消息即使命中正则或处于放行策略内也不会触发（按飞书 open_id 稳定匹配）。",
                          "Messages from excluded members are always skipped even when matching the regex or allowed by sender policy (matched by Lark open_id)."
                        )}
                        selectedIds={ignoredSenderIds}
                        memberNameById={memberNameById}
                        memberDirectory={memberDirectory}
                        chatId={chatId}
                        membersLoading={membersQuery.isLoading}
                        membersError={membersQuery.isError}
                        open={memberPickerOpen}
                        onToggleOpen={() => setMemberPickerOpen(prev => !prev)}
                        onToggleMember={toggleIgnoredMember}
                        onClear={() => {
                          setIgnoredSenderIds([]);
                          setIgnoredSenderNames({});
                        }}
                        onAddManual={addManualIgnoredMember}
                        testId="lark-regex-ignored-members"
                        pickerToggleTestId="lark-regex-ignored-members-toggle"
                      />

                      {/* 同话题后续触发策略（#35） */}
                      <div className="rounded-xl border border-zinc-200/80 bg-zinc-50/40 p-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-[11.5px] font-semibold text-zinc-700">
                            {L("同话题触发策略", "Same-Thread Trigger Policy")}
                          </span>
                          <span className="text-[10.5px] text-zinc-400">
                            {L("控制已唤起话题内未 @ 的后续消息", "Controls unmentioned follow-ups in the same thread")}
                          </span>
                        </div>
                        <div
                          role="radiogroup"
                          aria-label={L("同话题触发策略", "Same-Thread Trigger Policy")}
                          className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2"
                        >
                          {([
                            {
                              value: 'first_only' as const,
                              title: L("仅首次自动唤起（推荐）", "First Match Only (Recommended)"),
                              desc: L("首次命中后同话题未 @ 消息不再重复触发；显式 @ 机器人可继续同会话追问", "Auto-wakes once per thread; follow-up replies require @bot and stay in the same session")
                            },
                            {
                              value: 'every_match' as const,
                              title: L("每次命中都触发", "Every Matching Message"),
                              desc: L("同话题内每条命中正则的未 @ 消息都会再次自动唤起", "Triggers on every unmentioned message matching the regex in the thread")
                            }
                          ]).map(option => {
                            const active = threadTriggerPolicy === option.value;
                            return (
                              <button
                                key={option.value}
                                type="button"
                                role="radio"
                                aria-checked={active}
                                onClick={() => setThreadTriggerPolicy(option.value)}
                                className={`flex flex-col items-start rounded-xl border p-2.5 text-left transition-all ${
                                  active
                                    ? 'border-zinc-900 bg-white text-zinc-900 ring-1 ring-zinc-900/10'
                                    : 'border-zinc-200 bg-white text-zinc-600 hover:border-zinc-300 hover:text-zinc-900'
                                }`}
                              >
                                <div className="flex w-full items-center justify-between gap-1">
                                  <span className="text-[11px] font-semibold">{option.title}</span>
                                  <span
                                    className={`grid h-3.5 w-3.5 shrink-0 place-items-center rounded-full border ${
                                      active ? 'border-zinc-900 bg-zinc-900 text-white' : 'border-zinc-300 text-transparent'
                                    }`}
                                  >
                                    <Check size={8} />
                                  </span>
                                </div>
                                <p className="mt-1 text-[10px] leading-4 text-zinc-500">
                                  {option.desc}
                                </p>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  </SettingsDisclosureSection>

                  {/* 折叠高级区 #2：历史消息试跑与批量回扫 */}
                  <SettingsDisclosureSection
                    groupId="regex-backfill-advanced"
                    icon={Zap}
                    title={L('历史消息试跑与批量回扫', 'History Test & Batch Backfill')}
                    description={L('对群内最近 50 条历史消息做命中回扫，按勾选安全补发（带幂等去重与二次确认）。', 'Backfill matched historical messages from the last 50 group messages with idempotent deduplication.')}
                    summaryChips={[
                      chatId
                        ? L(`命中 ${selectionStats.matchedIds.length} 条 · 待补 ${selectionStats.uncompensatedMatchedIds.length} 条`, `${selectionStats.matchedIds.length} matched · ${selectionStats.uncompensatedMatchedIds.length} pending`)
                        : L('请先选择目标群聊', 'Select a group first')
                    ]}
                  >
                    <div className="space-y-2.5 text-[12px]">
                      <p className="text-[11.5px] leading-5 text-zinc-500">
                        {chatId
                          ? L(
                              `当前群聊最近 ${messages.length} 条消息中，共命中 ${selectionStats.matchedIds.length} 条（已补偿 ${selectionStats.compensatedMatchedCount} 条，未补偿 ${selectionStats.uncompensatedMatchedIds.length} 条）。`,
                              `Among the last ${messages.length} messages, ${selectionStats.matchedIds.length} matched (${selectionStats.compensatedMatchedCount} already backfilled, ${selectionStats.uncompensatedMatchedIds.length} pending).`
                            )
                          : L('先在第 1 步选择机器人与所在群聊，即可加载历史消息进行试跑与批量补偿。', 'Select a bot and target group above to preview history and run batch backfill.')}
                      </p>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setPreviewCollapsed(false);
                            setFilterMode('matched');
                            setMobilePane('preview');
                          }}
                          className="ui-press inline-flex h-9 items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50"
                        >
                          <Filter size={12} />
                          <span>{L("在预览栏仅看命中消息", "Show Matches in Preview")}</span>
                        </button>
                        <button
                          type="button"
                          disabled={!chatId || !hasValidActiveRegex || selectionStats.uncompensatedMatchedIds.length === 0 || anyBatchBusy || !selectedBot?.setupComplete}
                          onClick={() => {
                            setSelectedMessageIds(new Set(selectionStats.uncompensatedMatchedIds));
                            setBatchBackfillConfirmOpen(true);
                          }}
                          className="ui-press inline-flex h-9 items-center gap-1.5 rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          {anyBatchBusy ? <LoaderCircle size={12} className="animate-spin" /> : <Zap size={12} />}
                          <span>{L(`批量补偿未命中 (${selectionStats.uncompensatedMatchedIds.length})`, `Backfill Pending (${selectionStats.uncompensatedMatchedIds.length})`)}</span>
                        </button>
                      </div>
                    </div>
                  </SettingsDisclosureSection>
                </>
              )}
              </div>
            </div>

            {/* 左栏底部操作栏 */}
            <div className="flex shrink-0 items-center justify-between gap-2 border-t border-zinc-200/80 bg-white px-3.5 py-2.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-4">
              {selectedRuleId ? (
                confirmDelete ? (
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={deleteRule.isPending}
                      onClick={() => deleteRule.mutate(selectedRuleId)}
                      className="inline-flex h-11 items-center gap-1 rounded-xl bg-red-600 px-3 text-[13px] font-medium text-white hover:bg-red-700 disabled:opacity-40 sm:h-8 sm:rounded-lg sm:px-2.5 sm:text-[12px]"
                    >
                      {deleteRule.isPending ? <LoaderCircle size={13} className="animate-spin" /> : <Trash2 size={13} />}
                      {L("确认删除", "Confirm Delete")}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmDelete(false)}
                      className="h-11 rounded-xl px-3 text-[13px] text-zinc-500 hover:bg-zinc-100 sm:h-8 sm:rounded-lg sm:px-2 sm:text-[12px]"
                    >
                      {L("取消", "Cancel")}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(true)}
                    className="inline-flex h-11 items-center gap-1.5 rounded-xl border border-red-200/70 bg-red-50/40 px-3 text-[13px] font-medium text-red-600 transition-colors hover:bg-red-50 sm:h-8 sm:rounded-lg sm:border-transparent sm:bg-transparent sm:px-2 sm:text-[12px]"
                  >
                    <Trash2 size={14} className="sm:h-[13px] sm:w-[13px]" />
                    <span>{L("删除", "Delete")}</span>
                  </button>
                )
              ) : (
                <span className="hidden truncate text-[11px] text-zinc-400 sm:inline">
                  {chatId ? L("可先在右侧预览命中，再保存规则", "Preview matches on the right before saving") : L("选择机器人与群聊开始配置", "Select a bot and group to begin")}
                </span>
              )}

              <div className="ml-auto flex flex-1 shrink-0 items-center justify-end gap-2 sm:ml-0 sm:flex-none sm:gap-1.5">
                {dirty && (
                  <button
                    type="button"
                    disabled={saveRule.isPending}
                    onClick={handleDiscardRule}
                    className="inline-flex h-11 items-center rounded-xl border border-zinc-200 bg-white px-3 text-[13px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-45 sm:h-8 sm:rounded-lg sm:px-2.5 sm:text-[12px]"
                  >
                    {L("放弃改动", "Discard")}
                  </button>
                )}
                {chatId && (
                  <button
                    type="button"
                    onClick={() => setMobilePane('preview')}
                    className="inline-flex h-11 items-center gap-1.5 rounded-xl border border-zinc-200 bg-white px-3 text-[13px] font-medium text-zinc-700 hover:bg-zinc-50 lg:hidden"
                  >
                    <span>{L("看命中", "Preview")}</span>
                    <span className="rounded-full bg-amber-100 px-1.5 text-[10.5px] font-semibold tabular-nums text-amber-800">
                      {visibleMatchedCount}
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  data-testid="lark-regex-save-btn"
                  disabled={saveRule.isPending}
                  onClick={handleAttemptSave}
                  className="inline-flex h-11 min-w-[100px] flex-1 items-center justify-center gap-1.5 rounded-xl bg-zinc-900 px-4 text-[14px] font-medium text-white transition-all hover:bg-zinc-800 active:scale-[.98] disabled:cursor-not-allowed disabled:opacity-35 sm:h-8 sm:min-w-[92px] sm:flex-none sm:rounded-lg sm:px-3.5 sm:text-[12px]"
                >
                  {saveRule.isPending ? (
                    <>
                      <LoaderCircle size={13} className="animate-spin" />
                      <span>{L("保存中…", "Saving…")}</span>
                    </>
                  ) : savedNotice ? (
                    <>
                      <Check key="saved" size={14} className="ui-icon-pop text-emerald-400" />
                      <span>{L("已保存", "Saved")}</span>
                    </>
                  ) : (
                    <span>{selectedRuleId ? L("更新规则", "Update Rule") : L("保存规则", "Save Rule")}</span>
                  )}
                </button>
              </div>
            </div>
          </aside>

          {/* 右栏：群聊记录、正则命中预览 & 历史补偿工作区 */}
          <section
            className={`${
              mobilePane === 'preview'
                ? (previewCollapsed ? 'flex lg:hidden' : 'flex')
                : (previewCollapsed ? 'hidden' : 'hidden lg:flex')
            } min-h-0 min-w-0 flex-1 flex-col bg-white`}
          >
            {/* 预览顶栏：群信息 + 刷新 + 全部/仅看命中分段筛选器 */}
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-b border-zinc-200/80 px-3.5 py-2.5 sm:px-5 sm:py-3">
              <div className="flex min-w-0 items-center gap-2.5">
                {chatId ? (
                  <>
                    <CircleAvatar name={resolvedChatName} src={selectedChat?.avatar} size={32} />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <h3 className="truncate text-[13px] font-semibold text-zinc-900 sm:text-[14px]">
                          {resolvedChatName}
                        </h3>
                        <span className="hidden shrink-0 rounded-md bg-zinc-100 px-1.5 py-0.5 font-mono text-[10px] text-zinc-500 xl:inline">
                          {chatId}
                        </span>
                      </div>
                      <p className="truncate text-[11px] text-zinc-400">
                        {selectedBot ? L(`复用「${selectedBot.name}」的飞书设置`, `Reuses "${selectedBot.name}" Lark settings`) : L("请选择机器人", "Select a bot")}
                        {messages.length > 0 ? L(` · 最近 ${messages.length} 条消息`, ` · Latest ${messages.length} messages`) : ''}
                      </p>
                    </div>
                  </>
                ) : (
                  <div className="min-w-0">
                    <h3 className="text-[13px] font-semibold text-zinc-900">{L("群聊消息预览与历史命中补偿", "Message Preview & History Backfill")}</h3>
                    <p className="text-[11px] text-zinc-400">{L("选择机器人和所在群聊后加载最近消息", "Select a bot and group to load recent messages")}</p>
                  </div>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {chatId && (
                  <HoverTooltip content={L("重新拉取该群最近 50 条飞书消息", "Refetch latest 50 messages from this group")}>
                    <button
                      type="button"
                      disabled={messagesQuery.isFetching}
                      onClick={() => void messagesQuery.refetch()}
                      aria-label={L("刷新群聊消息", "Refresh group messages")}
                      className="grid h-10 w-10 place-items-center rounded-xl border border-zinc-200 bg-white text-zinc-600 transition-colors hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-40 sm:h-8 sm:w-8 sm:rounded-lg"
                    >
                      <RefreshCw size={14} className={`${messagesQuery.isFetching ? 'animate-spin' : ''} sm:h-[13px] sm:w-[13px]`} />
                    </button>
                  </HoverTooltip>
                )}

                {/* 全部消息 / 仅看命中 分段筛选器 */}
                <SlidingSegmented
                  role="tablist"
                  ariaLabel={L("消息筛选", "Filter messages")}
                  size="md"
                  itemClassName="px-2.5 text-[11px]"
                  value={filterMode}
                  onChange={setFilterMode}
                  options={[
                    {
                      value: 'all' as const,
                      label: (
                        <>
                          <span>{L("全部消息", "All")}</span>
                          <span className="tabular-nums text-zinc-400">({messages.length})</span>
                        </>
                      )
                    },
                    {
                      value: 'matched' as const,
                      label: (
                        <>
                          <Filter size={11} />
                          <span>{L("仅看命中", "Matches Only")}</span>
                          <span
                            key={visibleMatchedCount}
                            className={`ui-regex-count-pop rounded-full px-1.5 py-0.2 text-[10px] font-semibold tabular-nums ${
                              visibleMatchedCount > 0
                                ? 'bg-amber-100 text-amber-800'
                                : 'bg-zinc-200/80 text-zinc-500'
                            }`}
                          >
                            {visibleMatchedCount}
                          </span>
                        </>
                      )
                    }
                  ]}
                />
              </div>
            </div>

            {/* 批量历史补偿操作条（命中数 > 0 时丝滑展开） */}
            <div
              className="ui-regex-batch-bar shrink-0"
              data-open={Boolean(chatId && hasValidActiveRegex && selectionStats.matchedIds.length > 0)}
            >
              <div className="ui-regex-batch-bar-inner">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-200/70 bg-amber-50/60 px-3.5 py-2 sm:px-5">
                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-amber-900">
                    <button
                      type="button"
                      disabled={selectionStats.uncompensatedMatchedIds.length === 0}
                      onClick={handleToggleSelectAllUncompensated}
                      className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-amber-300/80 bg-white px-2.5 text-[11px] font-medium text-amber-900 transition-colors hover:bg-amber-50 disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      <Check size={11} />
                      <span>
                        {selectionStats.uncompensatedMatchedIds.length > 0
                          && selectionStats.uncompensatedMatchedIds.every(id => selectedMessageIds.has(id))
                          ? L("取消全选", "Clear")
                          : L(`全选未补偿 (${selectionStats.uncompensatedMatchedIds.length})`, `Select Unbackfilled (${selectionStats.uncompensatedMatchedIds.length})`)}
                      </span>
                    </button>
                    <span className="text-amber-800">
                      {L("共命中", "Matched ")} <strong className="tabular-nums">{selectionStats.matchedIds.length}</strong> {L("条", "")}
                      {senderPolicyDiagnostics.blockedCount > 0 && (
                        <> · <strong className="tabular-nums text-red-700">{senderPolicyDiagnostics.blockedCount}</strong> {L("条将被发送人策略拦截", "blocked by sender policy")}</>
                      )}
                      {selectionStats.compensatedMatchedCount > 0 && (
                        <> {L("· 已补偿", "· Backfilled")} <strong className="tabular-nums">{selectionStats.compensatedMatchedCount}</strong> {L("条", "")}</>
                      )}
                    </span>
                  </div>

                  <div className="flex items-center gap-2">
                    {selectionStats.selectedCount > 0 && (
                      <button
                        type="button"
                        onClick={() => setSelectedMessageIds(new Set())}
                        className="text-[11px] text-amber-800 hover:underline"
                      >
                        
                        {L("清空勾选", "Clear Selection")}
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={selectionStats.selectedCount === 0 || anyBatchBusy || !selectedBot?.setupComplete}
                      onClick={() => setBatchBackfillConfirmOpen(true)}
                      className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-zinc-900 px-3 text-[11px] font-medium text-white shadow-sm transition-all hover:bg-zinc-800 active:scale-[.98] disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {anyBatchBusy ? <LoaderCircle size={11} className="animate-spin" /> : <Zap size={11} />}
                      <span>{L("补偿所选 (", "Backfill Selected (")}{selectionStats.selectedCount})</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {/* 聊天记录消息流（借鉴 LarkAvatarPanel 对话流视觉语言） */}
            <div
              ref={messagesScrollRef}
              className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-zinc-50/45 px-3.5 py-3.5 sm:px-5 sm:py-4"
            >
              {!botId || !chatId ? (
                <div className="grid h-full place-items-center py-10 text-center">
                  <div className="max-w-[380px]">
                    <div className="mx-auto grid h-12 w-12 place-items-center rounded-2xl bg-white text-zinc-400 shadow-sm ring-1 ring-zinc-200">
                      <MessagesSquare size={22} />
                    </div>
                    <h4 className="mt-4 text-[14px] font-semibold text-zinc-900">{L("先选择一个飞书群聊", "Select a Lark Group First")}</h4>
                    <p className="mt-1.5 text-[12px] leading-5 text-zinc-500">
                      
                      {L("选中机器人和它所在的群聊后，这里会自动加载最近群聊记录；输入正则表达式即可实时高亮预览命中并一键发起历史补偿。", "Recent group messages load automatically once you pick a bot and group; enter a regex to highlight hits and run history backfill.")}
                    </p>
                    <div className="mt-5 grid grid-cols-1 gap-2 text-left sm:grid-cols-3">
                      {[
                        ['1', L("选群拉消息", "Load Group"), L("复用机器人凭证", "Uses bot credentials")],
                        ['2', L("正则预匹配", "Live Preview"), L("子串高亮筛选", "Match highlighting")],
                        ['3', L("历史补偿", "Backfill"), L("复用飞书设置", "Uses Lark settings")]
                      ].map(([step, title, hint]) => (
                        <div key={step} className="rounded-xl border border-zinc-200/80 bg-white p-2.5">
                          <span className="grid h-5 w-5 place-items-center rounded-full bg-zinc-100 text-[10px] font-semibold text-zinc-700">{step}</span>
                          <p className="mt-1.5 text-[11px] font-medium text-zinc-800">{title}</p>
                          <p className="mt-0.5 text-[10px] text-zinc-400">{hint}</p>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              ) : messagesQuery.isLoading ? (
                <ChatBubbleSkeletons />
              ) : messagesQuery.isError ? (
                <div className="grid h-full place-items-center py-8 text-center">
                  <div className="max-w-[420px] rounded-2xl border border-red-200 bg-white p-5 text-left shadow-sm">
                    <div className="flex items-start gap-2.5">
                      <AlertTriangle size={16} className="mt-0.5 shrink-0 text-red-500" />
                      <div className="min-w-0 flex-1">
                        <h4 className="text-[13px] font-semibold text-zinc-900">{L("无法读取该群聊历史消息", "Could not load group history")}</h4>
                        <p className="mt-1 break-words text-[12px] leading-5 text-red-600">
                          {messagesQuery.error instanceof Error ? messagesQuery.error.message : L("飞书接口请求失败", "Lark API request failed")}
                        </p>
                        <button
                          type="button"
                          onClick={() => void messagesQuery.refetch()}
                          className="mt-3 inline-flex h-8 items-center gap-1.5 rounded-lg border border-zinc-300 bg-white px-3 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50"
                        >
                          <RefreshCw size={12} />{L("重新加载", "Reload")}
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              ) : messages.length === 0 ? (
                <div className="grid h-full place-items-center py-10 text-center">
                  <div>
                    <MessagesSquare size={26} className="mx-auto text-zinc-300" />
                    <p className="mt-2 text-[12px] text-zinc-500">{L("该群聊最近暂无可读消息", "No readable recent messages in this group")}</p>
                    <p className="mt-0.5 text-[11px] text-zinc-400">{L("发送几条群消息后点右上角刷新即可预览匹配", "Send a few messages and click Refresh above to test matches")}</p>
                  </div>
                </div>
              ) : (
                <div>
                  {/* 仅看命中但命中数为 0 的温和空态提示 */}
                  {filterMode === 'matched' && hasValidActiveRegex && visibleMatchedCount === 0 && (
                    <div className="ui-empty-state mb-3 rounded-2xl border border-dashed border-zinc-300 bg-white px-4 py-8 text-center">
                      <Filter size={22} className="mx-auto text-zinc-300" />
                      <p className="mt-2 text-[13px] font-medium text-zinc-700">{L("当前最近", "None of the last ")} {messages.length}  {L("条消息均未命中该正则", " messages matched this regex")}</p>
                      <p className="mt-1 text-[11px] text-zinc-400">
                        
                        {L("试试调整表达式、切换", "Try adjusting the pattern, toggling ")} <code className="rounded bg-zinc-100 px-1 font-mono">i</code>  {L("大小写标志，或点击左侧「AI 生成正则」", " case sensitivity, or using \"AI Regex\"")}
                      </p>
                      <button
                        type="button"
                        onClick={() => setFilterMode('all')}
                        className="mt-3 inline-flex h-7 items-center rounded-lg border border-zinc-200 bg-zinc-50 px-3 text-[11px] font-medium text-zinc-700 hover:bg-zinc-100"
                      >
                        
                        {L("切回全部消息", "Show All Messages")}
                      </button>
                    </div>
                  )}

                  {filterMode === 'matched' && !hasValidActiveRegex && (
                    <div className="ui-empty-state mb-3 rounded-2xl border border-dashed border-zinc-300 bg-white px-4 py-8 text-center">
                      <Regex size={22} className="mx-auto text-zinc-300" />
                      <p className="mt-2 text-[13px] font-medium text-zinc-700">
                        {pattern.trim() ? L("请先修正左侧正则表达式语法", "Fix the regex syntax error on the left first") : L("输入正则表达式后即可筛选命中消息", "Enter a regex pattern to filter matching messages")}
                      </p>
                    </div>
                  )}

                  {messages.map(msg => {
                    const matchInfo = previewState.resultsById.get(msg.messageId);
                    const matched = Boolean(hasValidActiveRegex && matchInfo?.matched);
                    const spans = matched ? (matchInfo?.matches ?? EMPTY_SPANS) : EMPTY_SPANS;
                    const senderDiag = matched ? senderPolicyDiagnostics.byId.get(msg.messageId) : undefined;
                    const blockedBySenderPolicy = Boolean(matched && (senderDiag?.blocked ?? matchInfo?.blockedBySenderPolicy));
                    const senderBlockReason = senderDiag?.reason ?? matchInfo?.senderBlockReason;
                    const collapsed = filterMode === 'matched' && !matched;
                    const hitInfo = getMessageHitInfo(msg.messageId);

                    return (
                      <LarkRegexMessageRow
                        key={msg.messageId}
                        msg={msg}
                        matched={matched}
                        spans={spans}
                        skippedBot={Boolean(matchInfo?.skippedBot)}
                        skippedIgnoredSender={Boolean(matchInfo?.skippedIgnoredSender)}
                        blockedBySenderPolicy={blockedBySenderPolicy}
                        senderBlockReason={senderBlockReason}
                        collapsed={collapsed}
                        hasValidActiveRegex={hasValidActiveRegex}
                        isChecked={selectedMessageIds.has(msg.messageId)}
                        isBusy={busyMessageIds.has(msg.messageId)}
                        triggered={hitInfo.triggered}
                        hitSessionId={hitInfo.sessionId}
                        failedReason={hitInfo.failedReason}
                        botReady={Boolean(selectedBot?.setupComplete)}
                        onToggleSelect={toggleSelectMessage}
                        onOpenSession={handleOpenSessionStable}
                        onBackfillOne={handleBackfillOne}
                      />
                    );
                  })}
                </div>
              )}
            </div>
          </section>
        </div>
        </>
        )}
        </>
        )}
      </div>
  );

  const promptEditorModal = promptModalOpen ? (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={L("放大编辑预输入 Prompt 模板", "Expanded Prompt Template Editor")}
      className="ui-overlay fixed inset-0 z-[70] grid place-items-center bg-scrim/45 p-3 sm:p-6"
      onMouseDown={event => { if (event.currentTarget === event.target) setPromptModalOpen(false); }}
    >
      <div className="ui-dialog flex h-[min(700px,calc(100dvh-2rem))] w-full max-w-[820px] flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-[0_24px_64px_rgba(12,13,16,.28)]">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-zinc-200/80 px-5 py-3.5">
          <div className="min-w-0">
            <h3 className="truncate text-[14px] font-semibold text-zinc-900">
              {L("预输入 Prompt 模板 · 专注编辑", "Pre-injected Prompt Template · Focused Editor")}
            </h3>
            <p className="truncate text-[11px] text-zinc-500">
              {L("支持点击变量芯片在光标处插入，与规则配置页实时同步", "Click variable chips to insert at cursor; synced live with rule settings")}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <span className="rounded-full bg-zinc-100 px-2 py-0.5 text-[11px] tabular-nums text-zinc-500" title={promptTemplateTokens.title}>
              {promptTemplateTokens.label}
            </span>
            <button
              type="button"
              onClick={() => setPromptModalOpen(false)}
              className="inline-flex h-10 items-center gap-1 rounded-xl bg-zinc-900 px-3.5 text-[13px] font-medium text-white hover:bg-zinc-800 sm:h-8 sm:rounded-lg sm:px-3 sm:text-[12px]"
            >
              <Check size={14} className="sm:h-[13px] sm:w-[13px]" />
              <span>{L("完成", "Done")}</span>
            </button>
          </div>
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-3 p-5">
          <div className="flex shrink-0 flex-wrap gap-1.5">
            {templates.map(template => {
              const active = presetId === template.id;
              return (
                <button
                  key={template.id}
                  type="button"
                  onClick={() => handleApplyTemplate(template)}
                  className={`inline-flex items-center rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                    active
                      ? 'border-zinc-900 bg-zinc-900 text-white'
                      : 'border-zinc-200 bg-zinc-50 text-zinc-700 hover:border-zinc-300 hover:bg-white'
                  }`}
                >
                  {template.name}
                </button>
              );
            })}
          </div>
          <div className="ui-field-within flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-zinc-300 bg-white">
            <textarea
              ref={modalPromptTextareaRef}
              value={promptTemplate}
              onChange={event => setPromptTemplate(event.target.value)}
              placeholder={L("输入命中正则后发给 Agent 的预设指令…", "Enter instructions sent to the Agent on regex match…")}
              aria-label={L("预输入 Prompt 模板（大窗口）", "Pre-injected Prompt Template (Expanded)")}
              className="min-h-0 flex-1 resize-none bg-transparent px-4 py-3 text-[13px] leading-6 text-zinc-900 placeholder:text-zinc-400"
            />
            <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-t border-zinc-100 bg-zinc-50/80 px-3 py-2">
              <span className="mr-0.5 text-[10px] font-medium text-zinc-400">{L("插入变量：", "Insert variable:")}</span>
              {variables.map(item => (
                <HoverTooltip key={item.key} content={`${item.label}：${item.description}`}>
                  <button
                    type="button"
                    onClick={() => handleInsertVariable(item.token, true)}
                    className="inline-flex items-center rounded-md border border-zinc-200/90 bg-white px-2 py-0.5 font-mono text-[11px] text-zinc-600 transition-colors hover:border-zinc-400 hover:text-zinc-900"
                  >
                    {item.token}
                  </button>
                </HoverTooltip>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  ) : null;

  const batchBackfillConfirmDialog = (
    <ConfirmDialog
      open={batchBackfillConfirmOpen}
      tone="warning"
      title={L(`确认批量补偿 ${selectionStats.selectedCount} 条历史消息？`, `Backfill ${selectionStats.selectedCount} historical message(s)?`)}
      description={L(
        `将由机器人「${selectedBot?.name || botId}」向选中的 ${selectionStats.selectedCount} 条历史命中消息依次发起任务（已补偿过的消息会自动幂等跳过）。`,
        `Bot "${selectedBot?.name || botId}" will dispatch turns for the ${selectionStats.selectedCount} selected message(s) (previously backfilled items are skipped idempotently).`
      )}
      confirmLabel={L("确认批量补偿", "Confirm Backfill")}
      busy={anyBatchBusy}
      onCancel={() => { if (!anyBatchBusy) setBatchBackfillConfirmOpen(false); }}
      onConfirm={() => {
        const targets = messages.filter(item => selectedMessageIds.has(item.messageId));
        setBatchBackfillConfirmOpen(false);
        void runBackfill(targets, false);
      }}
    />
  );

  if (embedded) {
    return (
      <>
        {panelContent}
        {promptEditorModal}
        {batchBackfillConfirmDialog}
        {toast.toast}
      </>
    );
  }

  return (
    <div
      className="ui-overlay ui-overlay-sheet fixed inset-0 z-50 grid place-items-center bg-scrim/35 p-0 sm:p-4"
      onMouseDown={event => { if (event.currentTarget === event.target) onClose(); }}
    >
      {panelContent}
      {promptEditorModal}
      {batchBackfillConfirmDialog}
      {toast.toast}
    </div>
  );
}
