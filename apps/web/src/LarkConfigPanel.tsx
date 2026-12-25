import { lazy, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  ChevronRight,
  ExternalLink,
  Eye,
  EyeOff,
  FolderOpen,
  Info,
  KeyRound,
  MessageSquareText,
  Plus,
  Radio,
  RefreshCw,
  Regex,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Wrench,
  X,
  Zap
} from 'lucide-react';
import { Input, InputNumber, Switch } from 'antd';
import { defaultLarkTraceLimit, formatLarkListeningDisabledCopy, formatModelDisplayId, validateHighRiskPattern, validateLarkAllowlistEntries } from '@agent-dock/agent-dock-shared';
import { api, type Agent, type LarkAllowedUser, type LarkAssertionProviderType, type LarkAuthMode, type LarkBotConfig, type LarkGroupMainReplyMode, type LarkGroupSessionScope, type LarkJwtAlgorithm, type LarkMainRouteFallback, type LarkQueuedSteerMode, type LarkReactionConfirmationConfig, type LarkSessionRoute, type LarkSuperagentConfig, type LarkTurnSyncConfig } from './api';
import { BotAvatar } from './AgentIcon';
import { AiFieldHeader, AiTextAssistControl, useAiFlash } from './AiTextAssist';
import { CompactSelect } from './CompactSelect';
import { ModelSelect, buildConcreteReasoningEffortState } from './ModelSelect';
import { DeferredMount, DeferredSkeleton } from './DeferredMount';
import { ExitGate } from './ExitGate';
import { HoverTooltip } from './HoverTooltip';
import { DEFAULT_LARK_AUTH_FORM, DEFAULT_LARK_REACTION_CONFIRMATION, DEFAULT_LARK_SUPERAGENT, DEFAULT_LARK_TURN_SYNC, DEFAULT_NEW_LARK_BOT_FORM, buildLarkAuthPayload, canSaveHardGate, canToggleHardGate, hasSavedAppSecret, hasSavedPrivateKeyPem, hydrateLarkAuthForm, isLarkAuthFormReady, normalizeLarkAckEmojiForm, normalizeLarkGroupMainReplyMode, normalizeLarkGroupSessionScope, normalizeLarkMainRouteFallback, normalizeLarkReactionConfirmationForm, normalizeLarkSessionRoute, normalizeLarkSuperagentForm, normalizeLarkTurnSyncForm, resolveBotReactionTriggerConfig, resolveReasoningEffort, type LarkAuthFormState } from './lark-config-form';
import { ReactionEmojiPicker } from './ReactionEmojiPicker';
import { useCompanion } from './companion/useCompanion';
import { LarkRegistrationDialog } from './LarkRegistrationDialog';
import { LarkTurnSyncControls, summarizeLarkTurnSync } from './LarkTurnSyncControls';
import { agentModelsQueryKey, loadAgentModels, readCachedAgentModels } from './model-cache';
import { SuggestedValueInput } from './SuggestedValueInput';
import { ConfirmDialog, IconButton, SettingRow, SlidingSegmented } from './ui-controls';
import { useSyncFormFromRemote } from './useSyncFormFromRemote';
import { WebBaseUrlInput } from './WebBaseUrlInput';
import { useBi, useLocale } from './i18n';
import { LarkReactionTriggerPanel } from './LarkReactionTriggerPanel';
import { LarkListenerPipelinePanel } from './LarkListenerPipelinePanel';
import { LarkAllowlistEditor } from './LarkAllowlistEditor';
import { buildLarkAllowlistSavePayload, hydrateLarkAllowlistField, serializeAllowlistBindings } from './lark-allowlist-form';
import {
  SettingsDirtyGuardContext,
  useSettingsDeepLink,
  useSettingsDirtyGuard,
  type SettingsDeepLinkTarget
} from './settings/settings-context';
import { focusInvalidField } from './settings/form-validation';
import {
  InlineFieldError,
  RequiredMark,
  SettingsCard,
  SettingsDisclosureSection,
  SettingsPipelineStrip,
  SettingsStatusPill
} from './settings/SettingsPrimitives';

import { InlineErrorBoundary } from './error-boundary';
const PromptEditor = lazy(() => import('./PromptEditor'));

/**
 * Guard profile-sync form state updates against tab-switch races: if the user
 * switched to a different bot while `syncLarkBotProfile` was in flight, keep
 * the newly selected bot's name and banner untouched.
 */
export function applySyncedBotProfileResult(params: {
  activeAppId: string | null;
  targetAppId: string;
  appName: string;
  bannerText: string;
  setName: (name: string) => void;
  setSavedBanner: (banner: string) => void;
}): boolean {
  if (params.activeAppId !== params.targetAppId) return false;
  params.setName(params.appName);
  params.setSavedBanner(params.bannerText);
  return true;
}

function RowSegmented({ options, value, onChange, ariaLabel }: { options: Array<{ value: string; label: string }>; value: string; onChange(value: string): void; ariaLabel?: string }) {
  return <SlidingSegmented
    ariaLabel={ariaLabel}
    value={value}
    onChange={onChange}
    options={options}
    size="md"
    className="h-11 w-full shrink-0 min-[520px]:inline-grid min-[520px]:h-9 min-[520px]:w-auto"
    itemClassName="h-9 min-[520px]:h-7"
  />;
}

function AgentSelect({ agents, value, disabled, size = 'default', popupWidth, onChange }: { agents: Agent[]; value: string; disabled?: boolean; size?: 'default' | 'sm'; popupWidth?: number | false; onChange(value: string): void }) {
  const L = useBi();
  return <CompactSelect size={size} popupWidth={popupWidth} options={agents.map(agent => ({ value: agent.id, label: agent.name, meta: agent.version, agentId: agent.id }))} value={value} placeholder={L("选择 Agent", "Select Agent")} disabledText={L("未扫描到可用 Agent", "No available Agents detected")} disabled={disabled} onChange={onChange}/>;
}

const STEP2_DISCLOSURE_GROUPS = new Set([
  'lark-access-advanced',
  'lark-workspace-projects-advanced',
  'lark-superagent-advanced',
  'lark-agent-advanced',
  'lark-gate-advanced'
]);
const STEP1_DISCLOSURE_GROUPS = new Set(['lark-display-advanced', 'lark-auth-domain-advanced']);
const STEP2_FIELD_ANCHORS = new Set([
  'lark-ai-execution',
  'lark-safety-section',
  'lark-default-agent',
  'lark-default-model',
  'lark-workspace',
  'lark-project-root-dir',
  'lark-project-owner-open-id',
  'lark-allowed-users',
  'lark-peer-bots',
  'lark-superagent-settings',
  'group-session-scope',
  'group-main-reply-mode',
  'lark-pre-inject-prompt',
  'pre-inject-prompt',
  'lark-group-tools',
  'lark-gate-config',
  'lark-gate-overview',
  'lark-high-risk-pattern',
  'lark-session-route'
]);
const STEP1_FIELD_ANCHORS = new Set([
  'lark-credentials',
  'lark-listening',
  'lark-bot-connection',
  'lark-app-id',
  'lark-app-secret',
  'lark-web-base-url',
  'lark-trace-display',
  'lark-quiet-reply',
  'lark-solo-group-auto-wake',
  'lark-ack-reaction',
  'lark-reaction-confirmation',
  'lark-trace-limit',
  'lark-turn-sync',
  'lark-auth-mode',
  'lark-custom-domain'
]);

/** 按字段/折叠区实际归属解析目标步骤，优先于历史遗留的旧 step 编号。 */
export function resolveLarkDeepLinkStep(dl: SettingsDeepLinkTarget | null | undefined): 1 | 2 | undefined {
  if (!dl) return undefined;
  if (dl.fieldAnchor && STEP2_FIELD_ANCHORS.has(dl.fieldAnchor)) return 2;
  if (dl.fieldAnchor && STEP1_FIELD_ANCHORS.has(dl.fieldAnchor)) return 1;
  if (dl.expandAdvancedGroup && STEP2_DISCLOSURE_GROUPS.has(dl.expandAdvancedGroup)) return 2;
  if (dl.expandAdvancedGroup && STEP1_DISCLOSURE_GROUPS.has(dl.expandAdvancedGroup)) return 1;
  if (dl.step === 1 || dl.step === 2) return dl.step;
  return undefined;
}

function scrollToSettingsField(fieldId: string): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const run = () => {
    const el = document.querySelector<HTMLElement>(`[data-settings-field="${fieldId}"], [data-validation-field="${fieldId}"]`);
    el?.scrollIntoView?.({ behavior: 'smooth', block: 'center', inline: 'nearest' });
  };
  if (typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(run);
    });
  } else {
    setTimeout(run, 0);
  }
}
const REACTION_DEEP_LINK_ANCHORS = new Set([
  'reaction-trigger-enabled',
  'reaction-trigger-bots',
  'reaction-trigger-emoji',
  'reaction-trigger-route',
  'reaction-reply-enabled',
  'reaction-trigger-advanced',
  'reaction-session-scope',
  'reaction-multi-bot-direction'
]);
const LISTENER_PIPELINE_ANCHORS = new Set([
  'lark-listener-pipeline',
  'lark-reaction-diagnostics'
]);
const isListenerPipelineDeepLink = (dl: SettingsDeepLinkTarget | null | undefined) =>
  Boolean(
    dl && (
      dl.subTab === 'listener-pipeline'
      || (dl.fieldAnchor && LISTENER_PIPELINE_ANCHORS.has(dl.fieldAnchor))
    )
  );
const isReactionDeepLink = (dl: SettingsDeepLinkTarget | null | undefined) =>
  Boolean(
    dl && !isListenerPipelineDeepLink(dl) && (
      dl.subTab === 'reaction-trigger'
      || dl.expandAdvancedGroup === 'reaction-trigger-advanced'
      || (dl.fieldAnchor && REACTION_DEEP_LINK_ANCHORS.has(dl.fieldAnchor))
    )
  );

function compactWorkspaceHint(raw?: string): string {
  const trimmed = (raw ?? '').trim().replace(/[\\/]+$/, '');
  if (!trimmed) return '';
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 1 || trimmed.length <= 22) return trimmed;
  const tail2 = `…/${parts.slice(-2).join('/')}`;
  return tail2.length <= 26 ? tail2 : `…/${parts[parts.length - 1]}`;
}

export interface LarkConfigPanelProps {
  agents: Agent[];
  onClose(): void;
  onOpenRegexTriggers?(): void;
  embedded?: boolean;
}

export function LarkConfigPanel({ agents, onClose, onOpenRegexTriggers, embedded = false }: LarkConfigPanelProps) {
  const L = useBi();
  const locale = useLocale();
  const { deepLink, inSettingsCenter, navigateDeep, onAdopt } = useSettingsDeepLink('lark');
  const dirtyGuardCtx = useContext(SettingsDirtyGuardContext);
  const companion = useCompanion();
  const hasMainSession = Boolean(companion.adopted && companion.mainSession);
  const triggerAdoptMain = useCallback(() => {
    if (onAdopt) {
      onAdopt();
    } else if (inSettingsCenter) {
      navigateDeep({ category: 'automation', section: 'assistant', fieldAnchor: 'assistant-main-session' });
    }
  }, [onAdopt, inSettingsCenter, navigateDeep]);
  const [activeView, setActiveView] = useState<'bot' | 'reaction-trigger' | 'listener-pipeline'>(() =>
    isListenerPipelineDeepLink(deepLink)
      ? 'listener-pipeline'
      : isReactionDeepLink(deepLink)
        ? 'reaction-trigger'
        : 'bot'
  );
  const [reactionTargetAppId, setReactionTargetAppId] = useState<string | null>(() => deepLink?.itemId ?? null);
  const [registrationOpen, setRegistrationOpen] = useState(false);
  const qc = useQueryClient();
  const config = useQuery({ queryKey: ['lark-config'], queryFn: api.larkConfig });
  const reactionPolicyQuery = useQuery({ queryKey: ['lark-avatar-config'], queryFn: api.larkAvatarConfig });
  const capabilities = useQuery({ queryKey: ['system-capabilities'], queryFn: api.systemCapabilities });
  const [confirmation, setConfirmation] = useState<'incomplete' | 'discard' | 'delete'>();
  const [savedBanner, setSavedBanner] = useState<string>();
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const hydratedSelection = useRef<string | null>(null);
  const [selectedAppId, setSelectedAppId] = useState<string | null>(null);
  const [step, setStep] = useState<1 | 2>(() => resolveLarkDeepLinkStep(deepLink) ?? 1);
  const [name, setName] = useState('');
  const [workspace, setWorkspace] = useState('');
  const [projectRootDir, setProjectRootDir] = useState('');
  const [projectOwnerOpenId, setProjectOwnerOpenId] = useState('');
  const [webBaseUrl, setWebBaseUrl] = useState('');
  const [appId, setAppId] = useState('');
  const [authForm, setAuthForm] = useState<LarkAuthFormState>(DEFAULT_LARK_AUTH_FORM);
  const updateAuthForm = (patch: Partial<LarkAuthFormState>) => setAuthForm(prev => ({ ...prev, ...patch }));
  const [restrictUsers, setRestrictUsers] = useState(false);
  const [allowedUserNames, setAllowedUserNames] = useState<string[]>([]);
  const [allowedUserBindings, setAllowedUserBindings] = useState<Record<string, LarkAllowedUser>>({});
  const [allowedBotNames, setAllowedBotNames] = useState<string[]>([]);
  const [allowedBotBindings, setAllowedBotBindings] = useState<Record<string, LarkAllowedUser>>({});
  const [peerBotsAllowed, setPeerBotsAllowed] = useState<boolean>(DEFAULT_NEW_LARK_BOT_FORM.peerBotsAllowed);
  const [defaultAgentId, setDefaultAgentId] = useState('');
  const [defaultModel, setDefaultModel] = useState('');
  const [defaultReasoningEffort, setDefaultReasoningEffort] = useState('');
  const [preInjectPrompt, setPreInjectPrompt] = useState('');
  const [groupToolsEnabled, setGroupToolsEnabled] = useState<boolean>(DEFAULT_NEW_LARK_BOT_FORM.groupToolsEnabled);
  const [groupToolsAllowSend, setGroupToolsAllowSend] = useState<boolean>(DEFAULT_NEW_LARK_BOT_FORM.groupToolsAllowSend);
  const [groupSessionScope, setGroupSessionScope] = useState<LarkGroupSessionScope>(DEFAULT_NEW_LARK_BOT_FORM.groupSessionScope);
  const [groupMainReplyMode, setGroupMainReplyMode] = useState<LarkGroupMainReplyMode>(DEFAULT_NEW_LARK_BOT_FORM.groupMainReplyMode);
  const [sessionRoute, setSessionRoute] = useState<LarkSessionRoute>(DEFAULT_NEW_LARK_BOT_FORM.sessionRoute);
  const [mainRouteFallback, setMainRouteFallback] = useState<LarkMainRouteFallback>(DEFAULT_NEW_LARK_BOT_FORM.mainRouteFallback);
  const [highRiskAllowedUserNames, setHighRiskAllowedUserNames] = useState<string[]>([]);
  const [highRiskAllowedUserBindings, setHighRiskAllowedUserBindings] = useState<Record<string, LarkAllowedUser>>({});
  const [highRiskPattern, setHighRiskPattern] = useState('');
  const [gateEnabled, setGateEnabled] = useState<boolean>(DEFAULT_NEW_LARK_BOT_FORM.gateEnabled);
  const [hardGateEnabled, setHardGateEnabled] = useState(false);
  const [hookTrustConfirmed, setHookTrustConfirmed] = useState(false);
  const [showSecret, setShowSecret] = useState(false);
  const [listening, setListening] = useState<boolean>(DEFAULT_NEW_LARK_BOT_FORM.listening);
  const [pushIntervalMs, setPushIntervalMs] = useState<number>(DEFAULT_NEW_LARK_BOT_FORM.pushIntervalMs);
  const [traceLimit, setTraceLimit] = useState(String(defaultLarkTraceLimit));
  const [quietReply, setQuietReply] = useState<boolean>(DEFAULT_NEW_LARK_BOT_FORM.quietReply);
  const [soloGroupAutoWake, setSoloGroupAutoWake] = useState<boolean>(true);
  const [reactionResponseEnabled, setReactionResponseEnabled] = useState<boolean>(DEFAULT_NEW_LARK_BOT_FORM.reactionResponseEnabled);
  const [ackReactionEnabled, setAckReactionEnabled] = useState<boolean>(DEFAULT_NEW_LARK_BOT_FORM.ackReactionEnabled);
  const [ackReactionEmoji, setAckReactionEmoji] = useState<string>(DEFAULT_NEW_LARK_BOT_FORM.ackReactionEmoji);
  const [reactionConfirmation, setReactionConfirmation] = useState<LarkReactionConfirmationConfig>(DEFAULT_LARK_REACTION_CONFIRMATION);
  const [showQueuedCard, setShowQueuedCard] = useState<boolean>(DEFAULT_NEW_LARK_BOT_FORM.showQueuedCard);
  const [mentionOnProgressCard, setMentionOnProgressCard] = useState<boolean>(DEFAULT_NEW_LARK_BOT_FORM.mentionOnProgressCard);
  const [queuedSteerMode, setQueuedSteerMode] = useState<LarkQueuedSteerMode>(DEFAULT_NEW_LARK_BOT_FORM.queuedSteerMode);
  const [queuedSteerFallbackToInterrupt, setQueuedSteerFallbackToInterrupt] = useState<boolean>(DEFAULT_NEW_LARK_BOT_FORM.queuedSteerFallbackToInterrupt);
  const [turnSync, setTurnSync] = useState<LarkTurnSyncConfig>(DEFAULT_LARK_TURN_SYNC);
  const [superagent, setSuperagent] = useState<LarkSuperagentConfig>(DEFAULT_LARK_SUPERAGENT);

  // 可控展开状态：供报错定位、跨步跳转与深链精准展开
  const [displayOpen, setDisplayOpen] = useState(() => deepLink?.expandAdvancedGroup === 'lark-display-advanced');
  const [authDomainOpen, setAuthDomainOpen] = useState(() => deepLink?.expandAdvancedGroup === 'lark-auth-domain-advanced');
  const [projectBindingsOpen, setProjectBindingsOpen] = useState(() => deepLink?.expandAdvancedGroup === 'lark-workspace-projects-advanced');
  const [superagentOpen, setSuperagentOpen] = useState(() => deepLink?.expandAdvancedGroup === 'lark-superagent-advanced');
  const [agentAdvOpen, setAgentAdvOpen] = useState(() => deepLink?.expandAdvancedGroup === 'lark-agent-advanced');
  const [gateAdvOpen, setGateAdvOpen] = useState(() => deepLink?.expandAdvancedGroup === 'lark-gate-advanced');

  const [baselineSnapshot, setBaselineSnapshot] = useState<string | null>(null);

  const activeAppId = selectedAppId ?? config.data?.bots[0]?.appId ?? null;
  const activeAppIdRef = useRef(activeAppId);
  activeAppIdRef.current = activeAppId;
  const current = config.data?.bots.find(bot => bot.appId === activeAppId);
  const defaultWorkspace = agents.find(agent => agent.id === defaultAgentId)?.cwd || capabilities.data?.workingDirectory;
  const agentSelectionSaved = Boolean(current?.setupComplete && current.defaultAgentId === defaultAgentId);
  const defaultAgentLocked = Boolean(hardGateEnabled || current?.hardGateEnabled);
  const highRiskPatternValidation = useMemo(() => validateHighRiskPattern(highRiskPattern), [highRiskPattern]);
  const allowedUsersValidation = useMemo(
    () => validateLarkAllowlistEntries(allowedUserNames, { locale, target: 'user' }),
    [allowedUserNames, locale]
  );
  const allowedBotsValidation = useMemo(
    () => validateLarkAllowlistEntries(allowedBotNames, { locale, target: 'bot' }),
    [allowedBotNames, locale]
  );
  const highRiskUsersValidation = useMemo(
    () => validateLarkAllowlistEntries(highRiskAllowedUserNames, { locale, target: 'user' }),
    [highRiskAllowedUserNames, locale]
  );
  const highRiskFlash = useAiFlash();
  const hookStatus = useQuery({ queryKey: ['lark-hook-status', current?.appId, defaultAgentId], queryFn: () => api.larkHookStatus(current!.appId), enabled: Boolean(agentSelectionSaved && gateEnabled && step === 2) });
  const agentOptions = useQuery({ queryKey: agentModelsQueryKey(defaultAgentId, defaultModel), queryFn: () => loadAgentModels(defaultAgentId, defaultModel || undefined), enabled: Boolean(defaultAgentId), initialData: () => readCachedAgentModels(defaultAgentId, defaultModel || undefined), initialDataUpdatedAt: 0, refetchOnMount: 'always', staleTime: 5 * 60_000 });
  const refreshAgentOptions = useMutation({
    mutationFn: (input: { agentId: string; model?: string }) => loadAgentModels(input.agentId, input.model, true),
    onSuccess: (data, input) => qc.setQueryData(agentModelsQueryKey(input.agentId, input.model), data)
  });
  const hardGateFormState = { enabled: hardGateEnabled, persisted: Boolean(current?.hardGateEnabled), agentSelectionSaved, hookInstalled: Boolean(hookStatus.data?.installed) };
  const hardGateReadyToSave = canSaveHardGate(hardGateFormState);
  const hardGateCanToggle = canToggleHardGate(hardGateFormState);
  const hardGateHookMissing = Boolean(hardGateEnabled && current?.hardGateEnabled && hookStatus.isSuccess && !hookStatus.data.installed);
  const legacyHighRiskNeedsMigration = Boolean(gateEnabled && current?.highRiskAllowedEmails.length && !highRiskAllowedUserNames.length);
  const effectiveDefaultReasoningEffort = resolveReasoningEffort(defaultReasoningEffort, agentOptions.data?.warning ? undefined : agentOptions.data, agentOptions.isFetching);
  const reasoningSelectState = useMemo(
    () => buildConcreteReasoningEffortState({
      efforts: agentOptions.data?.reasoningEfforts ?? [],
      defaultEffort: agentOptions.data?.defaultReasoningEffort,
      value: effectiveDefaultReasoningEffort,
      locale
    }),
    [agentOptions.data?.reasoningEfforts, agentOptions.data?.defaultReasoningEffort, effectiveDefaultReasoningEffort, locale]
  );
  const promptAiContext = [
    L(`机器人名称：${name.trim() || appId.trim() || '未命名'}`, `Bot: ${name.trim() || appId.trim() || 'Untitled'}`),
    L(`Agent：${agents.find(agent => agent.id === defaultAgentId)?.name ?? (defaultAgentId || '未选择')}`, `Agent: ${agents.find(agent => agent.id === defaultAgentId)?.name ?? (defaultAgentId || 'None')}`),
    L(`工作区：${workspace.trim() || '使用 Agent 默认工作目录'}`, `Workspace: ${workspace.trim() || 'Agent default'}`),
    L(`群协作工具：${groupToolsEnabled ? (groupToolsAllowSend ? '已开启（可读写）' : '已开启（只读）') : '未开启'}`, `Group tools: ${groupToolsEnabled ? (groupToolsAllowSend ? 'Read & Write' : 'Read-only') : 'Off'}`),
    L(`回复模式：${quietReply ? '静默回复（最终答案由服务端自动发送）' : 'Trace 卡片'}`, `Reply mode: ${quietReply ? 'Quiet Reply' : 'Trace Card'}`),
    L(`群主流 @ 触发回复：${groupMainReplyMode === 'thread' ? '自动新建话题回复' : '直接回复主对话流'}`, `Group main-stream @mention reply: ${groupMainReplyMode === 'thread' ? 'Auto-new thread' : 'Direct reply'}`),
    L(`非飞书轮次同步：${summarizeLarkTurnSync(turnSync)}`, `Non-Lark turn sync: ${summarizeLarkTurnSync(turnSync)}`),
    L(`SuperAgent 编排：${superagent.defaultMode === 'on' ? '常开' : superagent.defaultMode === 'once' ? '单轮' : '关闭'}`, `SuperAgent: ${superagent.defaultMode}`)
  ].join('\n');

  const serializeForm = useCallback(
    (s: {
      appId: string;
      workspace: string;
      projectRootDir: string;
      projectOwnerOpenId: string;
      webBaseUrl: string;
      authForm: LarkAuthFormState;
      restrictUsers: boolean;
      allowedUserNames: string[];
      allowedUserBindings: Array<[string, string]>;
      allowedBotNames: string[];
      allowedBotBindings: Array<[string, string]>;
      peerBotsAllowed: boolean;
      defaultAgentId: string;
      defaultModel: string;
      defaultReasoningEffort: string;
      preInjectPrompt: string;
      groupToolsEnabled: boolean;
      groupToolsAllowSend: boolean;
      groupSessionScope: LarkGroupSessionScope;
      groupMainReplyMode: LarkGroupMainReplyMode;
      sessionRoute: LarkSessionRoute;
      mainRouteFallback: LarkMainRouteFallback;
      highRiskAllowedUserNames: string[];
      highRiskAllowedUserBindings: Array<[string, string]>;
      highRiskPattern: string;
      gateEnabled: boolean;
      hardGateEnabled: boolean;
      hookTrustConfirmed: boolean;
      listening: boolean;
      pushIntervalMs: number;
      traceLimit: string;
      quietReply: boolean;
      soloGroupAutoWake: boolean;
      reactionResponseEnabled: boolean;
      ackReactionEnabled: boolean;
      ackReactionEmoji: string;
      reactionConfirmation: LarkReactionConfirmationConfig;
      showQueuedCard: boolean;
      mentionOnProgressCard: boolean;
      queuedSteerMode: LarkQueuedSteerMode;
      queuedSteerFallbackToInterrupt: boolean;
      turnSync: LarkTurnSyncConfig;
      superagent: LarkSuperagentConfig;
    }) => JSON.stringify(s),
    []
  );

  const hydrateFromBot = useCallback((bot: LarkBotConfig | undefined) => {
    const nextAuth = hydrateLarkAuthForm(bot);
    const nextName = bot?.name ?? '';
    const nextWorkspace = bot?.workspace ?? '';
    const nextProjectRootDir = bot?.projectRootDir ?? '';
    const nextProjectOwnerOpenId = bot?.projectOwnerOpenId ?? '';
    const nextWebBaseUrl = bot?.webBaseUrl ?? '';
    const nextAppId = bot?.appId ?? '';
    const nextRestrictUsers = Boolean(bot?.allowedUsers.length || bot?.allowedEmails.length || bot?.allowedUserNames?.length);
    const hydratedUsers = hydrateLarkAllowlistField(bot?.allowedUsers, bot?.allowedUserNames);
    const nextAllowedUserNames = hydratedUsers.entries;
    const nextAllowedUserBindings = hydratedUsers.boundByEntry;
    const hydratedBots = hydrateLarkAllowlistField(bot?.allowedBots, bot?.allowedBotNames);
    const nextAllowedBotNames = hydratedBots.entries;
    const nextAllowedBotBindings = hydratedBots.boundByEntry;
    const nextPeerBotsAllowed = bot?.peerBotsAllowed !== false;
    const nextDefaultAgentId = agents.some(agent => agent.id === bot?.defaultAgentId) ? bot?.defaultAgentId ?? '' : agents[0]?.id ?? '';
    const nextDefaultModel = bot?.defaultModel ?? '';
    const nextDefaultReasoningEffort = bot?.defaultReasoningEffort ?? '';
    const nextListening = bot ? bot.listening : DEFAULT_NEW_LARK_BOT_FORM.listening;
    const nextPushIntervalMs = bot?.pushIntervalMs ?? DEFAULT_NEW_LARK_BOT_FORM.pushIntervalMs;
    const nextTraceLimit = (bot?.traceLimit ?? defaultLarkTraceLimit).toString();
    const nextQuietReply = bot ? bot.quietReply : DEFAULT_NEW_LARK_BOT_FORM.quietReply;
    const nextSoloGroupAutoWake = bot ? bot.soloGroupAutoWake !== false : true;
    const nextReactionResponseEnabled = bot ? bot.reactionResponseEnabled !== false : DEFAULT_NEW_LARK_BOT_FORM.reactionResponseEnabled;
    const nextAckReactionEnabled = bot ? bot.ackReactionEnabled !== false : DEFAULT_NEW_LARK_BOT_FORM.ackReactionEnabled;
    const nextAckReactionEmoji = normalizeLarkAckEmojiForm(bot?.ackReactionEmoji);
    const nextReactionConfirmation = bot?.reactionConfirmation ? normalizeLarkReactionConfirmationForm(bot.reactionConfirmation) : DEFAULT_LARK_REACTION_CONFIRMATION;
    const nextShowQueuedCard = bot ? bot.showQueuedCard !== false : DEFAULT_NEW_LARK_BOT_FORM.showQueuedCard;
    const nextMentionOnProgressCard = bot ? bot.mentionOnProgressCard === true : DEFAULT_NEW_LARK_BOT_FORM.mentionOnProgressCard;
    const nextQueuedSteerMode = bot ? (bot.queuedSteerMode ?? 'interrupt') : DEFAULT_NEW_LARK_BOT_FORM.queuedSteerMode;
    const nextQueuedSteerFallback = bot ? (bot.queuedSteerMode === 'mid-turn' && bot.queuedSteerFallbackToInterrupt === true) : DEFAULT_NEW_LARK_BOT_FORM.queuedSteerFallbackToInterrupt;
    const nextTurnSync = bot?.turnSync ? normalizeLarkTurnSyncForm(bot.turnSync) : DEFAULT_LARK_TURN_SYNC;
    const nextSuperagent = bot?.superagent ? normalizeLarkSuperagentForm(bot.superagent) : DEFAULT_LARK_SUPERAGENT;
    const nextPreInjectPrompt = bot?.preInjectPrompt ?? '';
    const nextGroupToolsEnabled = bot ? bot.groupToolsEnabled : DEFAULT_NEW_LARK_BOT_FORM.groupToolsEnabled;
    const nextGroupToolsAllowSend = bot ? bot.groupToolsAllowSend : DEFAULT_NEW_LARK_BOT_FORM.groupToolsAllowSend;
    const nextGroupSessionScope = bot ? normalizeLarkGroupSessionScope(bot.groupSessionScope) : DEFAULT_NEW_LARK_BOT_FORM.groupSessionScope;
    const nextGroupMainReplyMode = bot ? normalizeLarkGroupMainReplyMode(bot.groupMainReplyMode) : DEFAULT_NEW_LARK_BOT_FORM.groupMainReplyMode;
    const nextSessionRoute = bot ? normalizeLarkSessionRoute(bot.sessionRoute) : DEFAULT_NEW_LARK_BOT_FORM.sessionRoute;
    const nextMainRouteFallback = bot ? normalizeLarkMainRouteFallback(bot.mainRouteFallback) : DEFAULT_NEW_LARK_BOT_FORM.mainRouteFallback;
    const hydratedHighRiskUsers = hydrateLarkAllowlistField(bot?.highRiskAllowedUsers, bot?.highRiskAllowedUserNames);
    const nextHighRiskAllowedUserNames = hydratedHighRiskUsers.entries;
    const nextHighRiskAllowedUserBindings = hydratedHighRiskUsers.boundByEntry;
    const nextHighRiskPattern = bot?.highRiskPattern ?? '';
    const nextGateEnabled = bot ? bot.gateEnabled : DEFAULT_NEW_LARK_BOT_FORM.gateEnabled;
    const nextHardGateEnabled = bot?.hardGateEnabled ?? false;
    const nextHookTrustConfirmed = bot?.hookTrustConfirmed ?? false;

    setName(nextName);
    setWorkspace(nextWorkspace);
    setProjectRootDir(nextProjectRootDir);
    setProjectOwnerOpenId(nextProjectOwnerOpenId);
    setWebBaseUrl(nextWebBaseUrl);
    setAppId(nextAppId);
    setAuthForm(nextAuth);
    setRestrictUsers(nextRestrictUsers);
    setAllowedUserNames(nextAllowedUserNames);
    setAllowedUserBindings(nextAllowedUserBindings);
    setAllowedBotNames(nextAllowedBotNames);
    setAllowedBotBindings(nextAllowedBotBindings);
    setPeerBotsAllowed(nextPeerBotsAllowed);
    setDefaultAgentId(nextDefaultAgentId);
    setDefaultModel(nextDefaultModel);
    setDefaultReasoningEffort(nextDefaultReasoningEffort);
    setListening(nextListening);
    setPushIntervalMs(nextPushIntervalMs);
    setTraceLimit(nextTraceLimit);
    setQuietReply(nextQuietReply);
    setSoloGroupAutoWake(nextSoloGroupAutoWake);
    setReactionResponseEnabled(nextReactionResponseEnabled);
    setAckReactionEnabled(nextAckReactionEnabled);
    setAckReactionEmoji(nextAckReactionEmoji);
    setReactionConfirmation(nextReactionConfirmation);
    setShowQueuedCard(nextShowQueuedCard);
    setMentionOnProgressCard(nextMentionOnProgressCard);
    setQueuedSteerMode(nextQueuedSteerMode);
    setQueuedSteerFallbackToInterrupt(nextQueuedSteerFallback);
    setTurnSync(nextTurnSync);
    setSuperagent(nextSuperagent);
    setPreInjectPrompt(nextPreInjectPrompt);
    setGroupToolsEnabled(nextGroupToolsEnabled);
    setGroupToolsAllowSend(nextGroupToolsAllowSend);
    setGroupSessionScope(nextGroupSessionScope);
    setGroupMainReplyMode(nextGroupMainReplyMode);
    setSessionRoute(nextSessionRoute);
    setMainRouteFallback(nextMainRouteFallback);
    setHighRiskAllowedUserNames(nextHighRiskAllowedUserNames);
    setHighRiskAllowedUserBindings(nextHighRiskAllowedUserBindings);
    setHighRiskPattern(nextHighRiskPattern);
    setGateEnabled(nextGateEnabled);
    setHardGateEnabled(nextHardGateEnabled);
    setHookTrustConfirmed(nextHookTrustConfirmed);
    setSubmitAttempted(false);

    setBaselineSnapshot(serializeForm({
      appId: nextAppId,
      workspace: nextWorkspace,
      projectRootDir: nextProjectRootDir,
      projectOwnerOpenId: nextProjectOwnerOpenId,
      webBaseUrl: nextWebBaseUrl,
      authForm: nextAuth,
      restrictUsers: nextRestrictUsers,
      allowedUserNames: nextAllowedUserNames,
      allowedUserBindings: serializeAllowlistBindings(nextAllowedUserBindings),
      allowedBotNames: nextAllowedBotNames,
      allowedBotBindings: serializeAllowlistBindings(nextAllowedBotBindings),
      peerBotsAllowed: nextPeerBotsAllowed,
      defaultAgentId: nextDefaultAgentId,
      defaultModel: nextDefaultModel,
      defaultReasoningEffort: nextDefaultReasoningEffort,
      preInjectPrompt: nextPreInjectPrompt,
      groupToolsEnabled: nextGroupToolsEnabled,
      groupToolsAllowSend: nextGroupToolsAllowSend,
      groupSessionScope: nextGroupSessionScope,
      groupMainReplyMode: nextGroupMainReplyMode,
      sessionRoute: nextSessionRoute,
      mainRouteFallback: nextMainRouteFallback,
      highRiskAllowedUserNames: nextHighRiskAllowedUserNames,
      highRiskAllowedUserBindings: serializeAllowlistBindings(nextHighRiskAllowedUserBindings),
      highRiskPattern: nextHighRiskPattern,
      gateEnabled: nextGateEnabled,
      hardGateEnabled: nextHardGateEnabled,
      hookTrustConfirmed: nextHookTrustConfirmed,
      listening: nextListening,
      pushIntervalMs: nextPushIntervalMs,
      traceLimit: nextTraceLimit,
      quietReply: nextQuietReply,
      soloGroupAutoWake: nextSoloGroupAutoWake,
      reactionResponseEnabled: nextReactionResponseEnabled,
      ackReactionEnabled: nextAckReactionEnabled,
      ackReactionEmoji: nextAckReactionEmoji,
      reactionConfirmation: nextReactionConfirmation,
      showQueuedCard: nextShowQueuedCard,
      mentionOnProgressCard: nextMentionOnProgressCard,
      queuedSteerMode: nextQueuedSteerMode,
      queuedSteerFallbackToInterrupt: nextQueuedSteerFallback,
      turnSync: nextTurnSync,
      superagent: nextSuperagent
    }));
  }, [agents, serializeForm]);

  const currentSnapshot = useMemo(
    () => serializeForm({
      appId,
      workspace,
      projectRootDir,
      projectOwnerOpenId,
      webBaseUrl,
      authForm,
      restrictUsers,
      allowedUserNames,
      allowedUserBindings: serializeAllowlistBindings(allowedUserBindings),
      allowedBotNames,
      allowedBotBindings: serializeAllowlistBindings(allowedBotBindings),
      peerBotsAllowed,
      defaultAgentId,
      defaultModel,
      defaultReasoningEffort,
      preInjectPrompt,
      groupToolsEnabled,
      groupToolsAllowSend,
      groupSessionScope,
      groupMainReplyMode,
      sessionRoute,
      mainRouteFallback,
      highRiskAllowedUserNames,
      highRiskAllowedUserBindings: serializeAllowlistBindings(highRiskAllowedUserBindings),
      highRiskPattern,
      gateEnabled,
      hardGateEnabled,
      hookTrustConfirmed,
      listening,
      pushIntervalMs,
      traceLimit,
      quietReply,
      soloGroupAutoWake,
      reactionResponseEnabled,
      ackReactionEnabled,
      ackReactionEmoji,
      reactionConfirmation,
      showQueuedCard,
      mentionOnProgressCard,
      queuedSteerMode,
      queuedSteerFallbackToInterrupt,
      turnSync,
      superagent
    }),
    [
      serializeForm,
      appId,
      workspace,
      projectRootDir,
      projectOwnerOpenId,
      webBaseUrl,
      authForm,
      restrictUsers,
      allowedUserNames,
      allowedUserBindings,
      allowedBotNames,
      allowedBotBindings,
      peerBotsAllowed,
      defaultAgentId,
      defaultModel,
      defaultReasoningEffort,
      preInjectPrompt,
      groupToolsEnabled,
      groupToolsAllowSend,
      groupSessionScope,
      groupMainReplyMode,
      sessionRoute,
      mainRouteFallback,
      highRiskAllowedUserNames,
      highRiskAllowedUserBindings,
      highRiskPattern,
      gateEnabled,
      hardGateEnabled,
      hookTrustConfirmed,
      listening,
      pushIntervalMs,
      traceLimit,
      quietReply,
      soloGroupAutoWake,
      reactionResponseEnabled,
      ackReactionEnabled,
      ackReactionEmoji,
      reactionConfirmation,
      showQueuedCard,
      mentionOnProgressCard,
      queuedSteerMode,
      queuedSteerFallbackToInterrupt,
      turnSync,
      superagent
    ]
  );

  const dirty = baselineSnapshot !== null && currentSnapshot !== baselineSnapshot;

  useSyncFormFromRemote(config.data, () => {
    if (selectedAppId !== null) return;
    const targetStep = resolveLarkDeepLinkStep(deepLink);
    if (deepLink?.itemId && config.data?.bots.some(b => b.appId === deepLink.itemId)) {
      setSelectedAppId(deepLink.itemId);
      setStep(targetStep ?? 1);
      return;
    }
    const firstBot = config.data!.bots[0];
    setSelectedAppId(firstBot?.appId ?? '');
    setStep(targetStep ?? (firstBot && !firstBot.setupComplete ? 2 : 1));
  });

  useSyncFormFromRemote(config.data && selectedAppId !== null ? selectedAppId : null, () => {
    if (selectedAppId === null) return;
    if (hydratedSelection.current === selectedAppId) return;
    hydratedSelection.current = selectedAppId;
    setSavedBanner(undefined);
    syncProfile.reset();
    inspect.reset();
    const bot = config.data!.bots.find(item => item.appId === selectedAppId);
    hydrateFromBot(bot);
  });

  const lastHandledDeepLinkRef = useRef<SettingsDeepLinkTarget | null>(null);
  const pendingDeepLinkItemIdRef = useRef<{ target: SettingsDeepLinkTarget; itemId: string } | null>(null);
  const activeViewRef = useRef(activeView);
  activeViewRef.current = activeView;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const selectedAppIdRef = useRef(selectedAppId);
  selectedAppIdRef.current = selectedAppId;

  // 响应配置中心深链：每个深链对象仅消费一次，防止用户随后切回机器人/新增机器人时被旧深链拉回
  useEffect(() => {
    if (!deepLink || lastHandledDeepLinkRef.current === deepLink) return;
    lastHandledDeepLinkRef.current = deepLink;
    pendingDeepLinkItemIdRef.current = null;

    if (isListenerPipelineDeepLink(deepLink)) {
      const proceedPipeline = () => setActiveView('listener-pipeline');
      if (activeViewRef.current === 'reaction-trigger') {
        dirtyGuardCtx.requestProceed(proceedPipeline, { sourceId: 'lark-reaction-trigger' });
      } else if (activeViewRef.current === 'bot' && dirtyRef.current) {
        dirtyGuardCtx.requestProceed(proceedPipeline, { sourceId: 'lark-config' });
      } else {
        proceedPipeline();
      }
      return;
    }

    if (isReactionDeepLink(deepLink)) {
      const proceedReaction = () => {
        if (deepLink.itemId) setReactionTargetAppId(deepLink.itemId);
        setActiveView('reaction-trigger');
      };
      if (activeViewRef.current !== 'reaction-trigger') {
        if (activeViewRef.current === 'bot' && dirtyRef.current) {
          dirtyGuardCtx.requestProceed(proceedReaction, { sourceId: 'lark-config' });
        } else {
          proceedReaction();
        }
      } else if (deepLink.itemId) {
        setReactionTargetAppId(deepLink.itemId);
      }
      return;
    }

    const applyBotDeepLink = () => {
      setActiveView('bot');
      if (deepLink.itemId) {
        if (config.data?.bots.some(b => b.appId === deepLink.itemId)) {
          if (selectedAppIdRef.current !== deepLink.itemId && !dirtyRef.current) {
            hydratedSelection.current = null;
            setSelectedAppId(deepLink.itemId);
          }
        } else if (!config.data) {
          pendingDeepLinkItemIdRef.current = { target: deepLink, itemId: deepLink.itemId };
        }
      }
      const resolvedStep = resolveLarkDeepLinkStep(deepLink);
      if (resolvedStep) setStep(resolvedStep);
      if (deepLink.expandAdvancedGroup === 'lark-display-advanced') setDisplayOpen(true);
      if (deepLink.expandAdvancedGroup === 'lark-auth-domain-advanced') setAuthDomainOpen(true);
      if (deepLink.expandAdvancedGroup === 'lark-workspace-projects-advanced') setProjectBindingsOpen(true);
      if (deepLink.expandAdvancedGroup === 'lark-superagent-advanced') setSuperagentOpen(true);
      if (deepLink.expandAdvancedGroup === 'lark-agent-advanced') setAgentAdvOpen(true);
      if (deepLink.expandAdvancedGroup === 'lark-gate-advanced') setGateAdvOpen(true);
    };

    if (activeViewRef.current === 'reaction-trigger') {
      dirtyGuardCtx.requestProceed(applyBotDeepLink, { sourceId: 'lark-reaction-trigger' });
    } else {
      applyBotDeepLink();
    }
  }, [deepLink, config.data, dirtyGuardCtx]);

  // 若深链到达时机器人列表尚未加载完毕，加载完成后补选一次目标 itemId
  useEffect(() => {
    const pending = pendingDeepLinkItemIdRef.current;
    if (!pending || !config.data) return;
    pendingDeepLinkItemIdRef.current = null;
    if (
      activeViewRef.current === 'bot' &&
      !dirtyRef.current &&
      config.data.bots.some(b => b.appId === pending.itemId) &&
      selectedAppIdRef.current !== pending.itemId
    ) {
      hydratedSelection.current = null;
      setSelectedAppId(pending.itemId);
    }
  }, [config.data]);

  const inspect = useMutation({
    mutationFn: () => {
      const payload = buildLarkAuthPayload(authForm, appId, current);
      return api.inspectLarkBot({
        ...(payload.originalAppId ? { originalAppId: payload.originalAppId } : {}),
        appId: payload.appId,
        authMode: payload.authMode,
        ...(payload.appSecret ? { appSecret: payload.appSecret } : {}),
        ...(payload.clientAssertion ? { clientAssertion: payload.clientAssertion } : {}),
        ...(payload.domain !== undefined ? { domain: payload.domain } : {}),
        ...(payload.oauthBaseUrl !== undefined ? { oauthBaseUrl: payload.oauthBaseUrl } : {})
      });
    },
    onSuccess: result => setName(result.appName)
  });

  const syncProfile = useMutation({
    mutationFn: (targetAppId: string) => api.syncLarkBotProfile(targetAppId),
    onMutate: () => setSavedBanner(undefined),
    onSuccess: (data, targetAppId) => {
      qc.setQueryData(['lark-config'], data.config);
      void qc.invalidateQueries({ queryKey: ['lark-config'] });
      applySyncedBotProfileResult({
        activeAppId: activeAppIdRef.current,
        targetAppId,
        appName: data.botInfo.appName,
        bannerText: L(`已同步最新机器人头像与昵称：${data.botInfo.appName}`, `Synced latest bot avatar & name: ${data.botInfo.appName}`),
        setName,
        setSavedBanner
      });
    }
  });

  // BUG-05：两阶段保存清晰处理 stage 1 成功、stage 2 失败的部分成功状态并刷新 stage 1
  const save = useMutation({
    mutationFn: async () => {
      const authPayload = buildLarkAuthPayload(authForm, appId, current);
      const allowedUsersPayload = restrictUsers
        ? buildLarkAllowlistSavePayload(allowedUserNames, allowedUserBindings)
        : { users: [], names: [] };
      const allowedBotsPayload = peerBotsAllowed
        ? { users: [], names: [] }
        : buildLarkAllowlistSavePayload(allowedBotNames, allowedBotBindings);
      const highRiskPayload = buildLarkAllowlistSavePayload(highRiskAllowedUserNames, highRiskAllowedUserBindings);
      const larkSaved = await api.saveLarkConfig({
        stage: 'lark',
        ...authPayload,
        workspace: workspace.trim(),
        projectRootDir: projectRootDir.trim(),
        projectOwnerOpenId: projectOwnerOpenId.trim(),
        webBaseUrl: webBaseUrl.trim(),
        allowedUsers: allowedUsersPayload.users,
        allowedUserNames: allowedUsersPayload.names,
        allowedEmails: [],
        allowedBots: allowedBotsPayload.users,
        allowedBotNames: allowedBotsPayload.names,
        peerBotsAllowed,
        listening,
        pushIntervalMs,
        traceLimit: Number(traceLimit),
        quietReply,
        soloGroupAutoWake,
        reactionResponseEnabled,
        ackReactionEnabled,
        ackReactionEmoji,
        reactionConfirmation,
        showQueuedCard,
        mentionOnProgressCard,
        queuedSteerMode,
        queuedSteerFallbackToInterrupt: queuedSteerMode === 'mid-turn' && queuedSteerFallbackToInterrupt,
        turnSync,
        superagent
      });
      qc.setQueryData(['lark-config'], larkSaved);
      try {
        return await api.saveLarkConfig({
          stage: 'agent',
          originalAppId: appId.trim(),
          defaultAgentId,
          defaultModel: defaultModel.trim(),
          defaultReasoningEffort: effectiveDefaultReasoningEffort,
          preInjectPrompt,
          groupToolsEnabled,
          groupToolsAllowSend,
          groupSessionScope,
          groupMainReplyMode,
          sessionRoute,
          mainRouteFallback,
          highRiskAllowedUsers: highRiskPayload.users,
          highRiskAllowedUserNames: highRiskPayload.names,
          highRiskAllowedEmails: [],
          highRiskPattern,
          gateEnabled,
          softGateEnabled: gateEnabled,
          hardGateEnabled,
          hookTrustConfirmed
        });
      } catch (stage2Err) {
        const savedId = appId.trim();
        setSelectedAppId(savedId);
        updateAuthForm({ appSecret: '', privateKeyPem: '', clearAppSecret: false });
        void qc.invalidateQueries({ queryKey: ['lark-config'] });
        const detail = stage2Err instanceof Error ? stage2Err.message : String(stage2Err);
        throw new Error(
          L(
            `连接飞书（第 1 步）已保存并生效，但绑定 AI 与安全（第 2 步）保存失败：${detail}`,
            `Connect Lark settings (Step 1) saved, but Agent & Safety settings (Step 2) failed: ${detail}`
          )
        );
      }
    },
    onSuccess: data => {
      qc.setQueryData(['lark-config'], data);
      const savedId = appId.trim();
      setSelectedAppId(savedId);
      const savedBot = data.bots.find(b => b.appId === savedId);
      hydratedSelection.current = savedId;
      if (savedBot) {
        hydrateFromBot(savedBot);
      } else {
        updateAuthForm({ appSecret: '', privateKeyPem: '', clearAppSecret: false });
      }
      void qc.invalidateQueries({ queryKey: ['lark-hook-status', savedId] });
      if (embedded) {
        setSavedBanner(L("飞书机器人配置已保存并生效", "Lark bot configuration saved and active"));
      } else {
        onClose();
      }
    }
  });

  const installHook = useMutation({
    mutationFn: async () => {
      const highRiskPayload = buildLarkAllowlistSavePayload(highRiskAllowedUserNames, highRiskAllowedUserBindings);
      const saved = await api.saveLarkConfig({
        stage: 'agent',
        originalAppId: current!.appId,
        workspace: workspace.trim(),
        defaultAgentId,
        defaultModel: defaultModel.trim(),
        defaultReasoningEffort: effectiveDefaultReasoningEffort,
        preInjectPrompt,
        listening,
        groupToolsEnabled,
        groupToolsAllowSend,
        groupSessionScope,
        groupMainReplyMode,
        sessionRoute,
        mainRouteFallback,
        highRiskAllowedUsers: highRiskPayload.users,
        highRiskAllowedUserNames: highRiskPayload.names,
        highRiskAllowedEmails: [],
        highRiskPattern,
        gateEnabled: true,
        softGateEnabled: true,
        hardGateEnabled: false,
        hookTrustConfirmed: false
      });
      qc.setQueryData(['lark-config'], saved);
      return api.installLarkHook(current!.appId, highRiskPattern);
    },
    onSuccess: result => { qc.setQueryData(['lark-hook-status', current!.appId, defaultAgentId], result); setGateEnabled(true); setHardGateEnabled(false); setHookTrustConfirmed(true); void qc.invalidateQueries({ queryKey: ['lark-config'] }); }
  });

  const remove = useMutation({
    mutationFn: () => api.deleteLarkConfig(current!.appId),
    onSuccess: data => {
      qc.setQueryData(['lark-config'], data);
      const firstBot = data.bots[0];
      hydratedSelection.current = null;
      setSelectedAppId(firstBot?.appId ?? '');
      setStep(firstBot && !firstBot.setupComplete ? 2 : 1);
      setConfirmation(undefined);
    }
  });

  const pickWorkspace = useMutation({ mutationFn: api.selectDirectory, onSuccess: result => setWorkspace(result.path) });
  const pickProjectRootDir = useMutation({ mutationFn: api.selectDirectory, onSuccess: result => setProjectRootDir(result.path) });
  const botProjectBindings = useQuery({
    queryKey: ['lark-project-bindings', 'bot', current?.appId ?? ''],
    queryFn: () => api.larkProjectBindings({ appId: current!.appId }),
    enabled: Boolean(current?.appId)
  });
  const unbindBotProject = useMutation({
    mutationFn: ({ appId: targetAppId, chatId }: { appId: string; chatId: string }) => api.unbindLarkProject(targetAppId, chatId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['lark-project-bindings'] });
    }
  });
  const toggleBotProjectSyncWeb = useMutation({
    mutationFn: (body: { appId: string; chatId: string; syncWebTurns: boolean | null }) =>
      api.updateLarkProjectSyncWebTurns(body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['lark-project-bindings'] });
    }
  });

  // BUG-05：显式校验 traceLimit 为 1–200 正整数 + 逐 Step 汇总错误列表
  const traceLimitNumeric = traceLimit.trim() === '' ? Number.NaN : Number(traceLimit);
  const traceLimitValid = Number.isInteger(traceLimitNumeric) && traceLimitNumeric >= 1 && traceLimitNumeric <= 200;
  const pushIntervalValid = Number.isInteger(pushIntervalMs) && pushIntervalMs >= 500 && pushIntervalMs <= 20000;

  const agentCapabilitiesPending = step === 2 && Boolean(defaultAgentId) && !agentOptions.data && (agentOptions.isLoading || agentOptions.isFetching);
  const agentCapabilitiesReady = step !== 2 || Boolean(agentOptions.data);
  const authReady = isLarkAuthFormReady(authForm, appId, current);

  const step1Errors = useMemo(() => {
    const list: Array<{ message: string; group?: 'display' | 'auth' }> = [];
    if (!authReady) {
      list.push({
        message: authForm.authMode === 'client_assertion'
          ? L('请填写 App ID 与完整的 Client Assertion 鉴权参数', 'Enter App ID and complete Client Assertion auth parameters')
          : L('请填写 App ID 与 App Secret 凭据', 'Enter App ID and App Secret credentials'),
        group: authForm.authMode === 'client_assertion' ? 'auth' : undefined
      });
    }
    if (!quietReply && !pushIntervalValid) {
      list.push({ message: L('飞书推送间隔必须在 500–20000 ms 之间', 'Push interval must be between 500 and 20000 ms'), group: 'display' });
    }
    if (!quietReply && !traceLimitValid) {
      list.push({ message: L('Trace 阶段上限必须为 1–200 的正整数', 'Trace step limit must be a positive integer (1–200)'), group: 'display' });
    }
    return list;
  }, [authReady, authForm.authMode, quietReply, pushIntervalValid, traceLimitValid, L]);

  const step2Errors = useMemo(() => {
    const list: Array<{ message: string; openGate?: boolean }> = [];
    if (!defaultAgentId) {
      list.push({ message: L('请先选择默认执行 Agent', 'Select a default execution Agent') });
    }
    if (restrictUsers && !allowedUserNames.length) {
      list.push({ message: L('已限制指定成员，请至少添加 1 位成员姓名或成员 ID', 'Add at least 1 allowed member name or ou_ ID') });
    } else if (restrictUsers && !allowedUsersValidation.valid) {
      list.push({ message: allowedUsersValidation.invalid[0]!.message });
    }
    if (!peerBotsAllowed && !allowedBotNames.length) {
      list.push({ message: L('已限制指定互聊机器人，请至少添加 1 个机器人名称或 ID', 'Add at least 1 allowed peer bot name or ou_ ID') });
    } else if (!peerBotsAllowed && !allowedBotsValidation.valid) {
      list.push({ message: allowedBotsValidation.invalid[0]!.message });
    }
    if (gateEnabled && !highRiskUsersValidation.valid) {
      list.push({ message: highRiskUsersValidation.invalid[0]!.message, openGate: true });
    }
    if (gateEnabled && !highRiskPatternValidation.valid) {
      list.push({ message: L('高危操作正则表达式语法无效', 'High-risk regex pattern is invalid'), openGate: true });
    }
    if (legacyHighRiskNeedsMigration) {
      list.push({ message: L('需先将旧高危邮箱名单迁移为姓名或成员 ID', 'Migrate legacy high-risk email allowlist to names or ou_ IDs'), openGate: true });
    }
    if (!hardGateReadyToSave) {
      list.push({ message: L('开启硬门禁前需先保存默认 Agent 并配置 Hook', 'Save default Agent and configure Hook before enabling Hard Gate'), openGate: true });
    }
    return list;
  }, [defaultAgentId, restrictUsers, allowedUserNames.length, allowedUsersValidation, peerBotsAllowed, allowedBotNames.length, allowedBotsValidation, gateEnabled, highRiskUsersValidation, highRiskPatternValidation.valid, legacyHighRiskNeedsMigration, hardGateReadyToSave, L]);

  const larkStageValid = step1Errors.length === 0;
  const agentStageValid = Boolean(step2Errors.length === 0 && agentCapabilitiesReady);
  const advancesToAgentStep = step === 1 && !current?.setupComplete;
  const canSave = advancesToAgentStep ? larkStageValid : larkStageValid && agentStageValid;
  const larkCredentialsReady = authReady;
  const formError = refreshAgentOptions.error ?? save.error ?? remove.error ?? pickWorkspace.error ?? inspect.error ?? syncProfile.error ?? installHook.error ?? (agentOptions.data ? undefined : agentOptions.error) ?? config.error;
  const permissionSettingsUrl = /^cli_[\w-]+$/.test(appId.trim()) ? `https://open.larkoffice.com/app/${encodeURIComponent(appId.trim())}/auth` : undefined;
  const permissionRelatedError = Boolean(formError && /权限|permission|通讯录|邮箱|open[_ ]?id|资源点|visible range/i.test(formError.message));

  const locateFirstInvalidField = useCallback(() => {
    const focusStep1 = () => {
      if (!appId.trim()) {
        setStep(1);
        focusInvalidField({ fieldId: 'lark-app-id' });
        return true;
      }
      if (authForm.authMode === 'app_secret' && !hasSavedAppSecret(current) && !authForm.appSecret.trim()) {
        setStep(1);
        focusInvalidField({ fieldId: 'lark-app-secret' });
        return true;
      }
      if (authForm.authMode === 'client_assertion' && !authReady) {
        setStep(1);
        focusInvalidField({ fieldId: 'lark-jwt-credential' });
        return true;
      }
      if (!quietReply && !pushIntervalValid) {
        setStep(1);
        setDisplayOpen(true);
        focusInvalidField({ fieldId: 'lark-push-interval' });
        return true;
      }
      if (!quietReply && !traceLimitValid) {
        setStep(1);
        setDisplayOpen(true);
        focusInvalidField({ fieldId: 'lark-trace-limit' });
        return true;
      }
      return false;
    };
    const focusStep2 = () => {
      if (!defaultAgentId) {
        setStep(2);
        focusInvalidField({ fieldId: 'lark-default-agent' });
        return true;
      }
      if (restrictUsers && (!allowedUserNames.length || !allowedUsersValidation.valid)) {
        setStep(2);
        focusInvalidField({ fieldId: 'lark-allowed-users-input' });
        return true;
      }
      if (!peerBotsAllowed && (!allowedBotNames.length || !allowedBotsValidation.valid)) {
        setStep(2);
        focusInvalidField({ fieldId: 'lark-allowed-bots-input' });
        return true;
      }
      if (legacyHighRiskNeedsMigration || (gateEnabled && !highRiskUsersValidation.valid)) {
        setStep(2);
        setGateAdvOpen(true);
        focusInvalidField({ fieldId: 'lark-high-risk-users' });
        return true;
      }
      if (step2Errors.length > 0) {
        setStep(2);
        setGateAdvOpen(true);
        focusInvalidField({ fieldId: 'lark-high-risk-pattern' });
        return true;
      }
      return false;
    };
    if (step === 1) {
      if (focusStep1()) return;
      if (!advancesToAgentStep) focusStep2();
    } else {
      if (focusStep2()) return;
      focusStep1();
    }
  }, [
    step,
    appId,
    authForm.authMode,
    authForm.appSecret,
    current,
    authReady,
    restrictUsers,
    allowedUserNames.length,
    allowedUsersValidation.valid,
    peerBotsAllowed,
    allowedBotNames.length,
    allowedBotsValidation.valid,
    gateEnabled,
    highRiskUsersValidation.valid,
    legacyHighRiskNeedsMigration,
    quietReply,
    pushIntervalValid,
    traceLimitValid,
    advancesToAgentStep,
    defaultAgentId,
    step2Errors.length
  ]);

  // 计算跨 Step 阻塞原因与一键跳转修复动作（BUG-05）
  const saveBlocker = useMemo<{ reason: string; actionLabel?: string; onAction?: () => void } | null>(() => {
    if (canSave) return null;
    if (step === 1) {
      if (step1Errors.length > 0) {
        const first = step1Errors[0]!;
        return {
          reason: first.message,
          actionLabel: L('定位填写', 'Go to field'),
          onAction: locateFirstInvalidField
        };
      }
      if (!advancesToAgentStep && step2Errors.length > 0) {
        const first = step2Errors[0]!;
        return {
          reason: L(`第 2 步「绑定 AI 与安全」有 ${step2Errors.length} 项待修正：${first.message}`, `Step 2 (Agent & Safety) has ${step2Errors.length} issue(s): ${first.message}`),
          actionLabel: L('前往第 2 步定位', 'Go to Step 2'),
          onAction: locateFirstInvalidField
        };
      }
    } else {
      if (step2Errors.length > 0) {
        const first = step2Errors[0]!;
        return {
          reason: first.message,
          actionLabel: first.openGate ? L('展开门禁详情', 'Show Gate details') : L('定位填写', 'Go to field'),
          onAction: locateFirstInvalidField
        };
      }
      if (step1Errors.length > 0) {
        const first = step1Errors[0]!;
        return {
          reason: L(`第 1 步「连接飞书」有 ${step1Errors.length} 项待修正：${first.message}`, `Step 1 (Connect Lark) has ${step1Errors.length} issue(s): ${first.message}`),
          actionLabel: L('前往第 1 步定位', 'Go to Step 1'),
          onAction: locateFirstInvalidField
        };
      }
      if (agentCapabilitiesPending) {
        return { reason: L('正在读取所选 Agent 模型列表…', 'Loading model list for selected Agent…') };
      }
    }
    return null;
  }, [canSave, step, step1Errors, step2Errors, advancesToAgentStep, agentCapabilitiesPending, locateFirstInvalidField, L]);

  // Hook 按钮置灰原因（BUG-05）
  const hookDisabledReason = useMemo(() => {
    if (!current) return L('请先完成并保存机器人基础配置', 'Save the bot configuration first');
    if (hardGateEnabled) return L('硬门禁已开启，如需重配请先关闭硬门禁开关', 'Hard Gate is active; toggle it off before reconfiguring');
    if (legacyHighRiskNeedsMigration) return L('请先将旧高危邮箱名单迁移为真实姓名', 'Migrate legacy high-risk email allowlist first');
    if (!workspace.trim()) return L('需先在上方「AI 执行环境 → 工作区」填写工作区目录路径后才能配置本地 Hook', 'Set a workspace directory in "AI Execution → Workspace" above before installing the local Hook');
    if (!highRiskPatternValidation.valid) return L('请先修复上方高危操作正则表达式语法错误', 'Fix the invalid high-risk regex pattern above');
    if (hookStatus.data?.supported === false) return hookStatus.data.reason ?? L('当前 Agent 不支持原生 Hook 硬门禁', 'This Agent does not support native Hook Hard Gate');
    return undefined;
  }, [current, hardGateEnabled, legacyHighRiskNeedsMigration, workspace, highRiskPatternValidation.valid, hookStatus.data, L]);

  const handleSaveForGuard = useCallback(async () => {
    if (!canSave || advancesToAgentStep) {
      setSubmitAttempted(true);
      locateFirstInvalidField();
      return false;
    }
    try {
      await save.mutateAsync();
      return true;
    } catch {
      return false;
    }
  }, [canSave, advancesToAgentStep, save, locateFirstInvalidField]);

  const handleDiscard = useCallback(() => {
    hydrateFromBot(current);
    setSavedBanner(undefined);
    setSubmitAttempted(false);
  }, [hydrateFromBot, current]);

  const { confirmBeforeSwitch } = useSettingsDirtyGuard('lark-config', {
    dirty: activeView === 'bot' && dirty,
    saving: save.isPending,
    label: L('飞书机器人', 'Lark Bots'),
    onSave: advancesToAgentStep ? undefined : handleSaveForGuard,
    onDiscard: handleDiscard
  });

  const selectBotGuarded = useCallback((targetAppId: string, targetStep: 1 | 2, options?: { openDisplay?: boolean }) => {
    const proceed = () => {
      setActiveView('bot');
      if (selectedAppId !== targetAppId) {
        hydratedSelection.current = null;
        setSelectedAppId(targetAppId);
      }
      setStep(targetStep);
      if (options?.openDisplay) setDisplayOpen(true);
    };
    if (activeView === 'reaction-trigger') {
      dirtyGuardCtx.requestProceed(proceed, { sourceId: 'lark-reaction-trigger' });
      return;
    }
    if (selectedAppId === targetAppId) {
      setStep(targetStep);
      if (options?.openDisplay) setDisplayOpen(true);
      return;
    }
    confirmBeforeSwitch(proceed);
  }, [activeView, selectedAppId, dirtyGuardCtx, confirmBeforeSwitch]);

  const openReactionTriggerGuarded = useCallback((targetAppId?: string) => {
    const explicitTarget = targetAppId?.trim() || null;
    const proceed = () => {
      setReactionTargetAppId(explicitTarget);
      setActiveView('reaction-trigger');
    };
    if (activeView === 'reaction-trigger') {
      if (explicitTarget) setReactionTargetAppId(explicitTarget);
      return;
    }
    if (activeView === 'listener-pipeline') {
      proceed();
      return;
    }
    confirmBeforeSwitch(proceed);
  }, [activeView, confirmBeforeSwitch]);

  const openListenerPipelineGuarded = useCallback(() => {
    if (activeView === 'listener-pipeline') return;
    if (activeView === 'reaction-trigger') {
      dirtyGuardCtx.requestProceed(() => setActiveView('listener-pipeline'), { sourceId: 'lark-reaction-trigger' });
      return;
    }
    confirmBeforeSwitch(() => setActiveView('listener-pipeline'));
  }, [activeView, dirtyGuardCtx, confirmBeforeSwitch]);

  const requestClose = () => {
    if (activeView === 'reaction-trigger') {
      dirtyGuardCtx.requestProceed(onClose, { sourceId: 'lark-reaction-trigger' });
      return;
    }
    if (activeView === 'listener-pipeline') {
      onClose();
      return;
    }
    const incompleteDraft = Boolean(current && !current.setupComplete);
    const unsavedNewBot = !current && selectedAppId === '' && Boolean(
      appId.trim()
      || authForm.appSecret.trim()
      || authForm.privateKeyPath.trim()
      || authForm.privateKeyPem.trim()
      || authForm.execCommand.trim()
      || workspace.trim()
    );
    if (incompleteDraft) { setConfirmation('incomplete'); return; }
    if (unsavedNewBot || dirty) { setConfirmation('discard'); return; }
    onClose();
  };

  const reactionTabStatus = useMemo<'off' | 'ok' | 'warn'>(() => {
    const bots = config.data?.bots ?? [];
    const legacyCfg = reactionPolicyQuery.data?.config;
    const enabledBots = bots.filter(bot => resolveBotReactionTriggerConfig(bot, legacyCfg).enabled);
    if (enabledBots.length === 0) return 'off';
    if (config.data?.listeningDisabled) return 'warn';
    const allHealthy = enabledBots.every(bot => bot.listening && bot.reactionResponseEnabled !== false);
    return allHealthy ? 'ok' : 'warn';
  }, [reactionPolicyQuery.data?.config, config.data?.bots, config.data?.listeningDisabled]);

  const listenerTabStatus = useMemo<'off' | 'ok' | 'warn'>(() => {
    const bots = config.data?.bots ?? [];
    if (bots.length === 0) return 'off';
    if (config.data?.listeningDisabled) return 'warn';
    const listeningBots = bots.filter(bot => bot.listening);
    if (listeningBots.length === 0) return 'warn';
    return listeningBots.every(bot => bot.activeListening) ? 'ok' : 'warn';
  }, [config.data?.bots, config.data?.listeningDisabled]);

  // 计算各折叠区已自定义项数
  const displayCustomizedCount = useMemo(() => {
    let n = 0;
    if (quietReply !== DEFAULT_NEW_LARK_BOT_FORM.quietReply) n++;
    if (!soloGroupAutoWake) n++;
    if (reactionResponseEnabled !== DEFAULT_NEW_LARK_BOT_FORM.reactionResponseEnabled) n++;
    if (ackReactionEnabled !== DEFAULT_NEW_LARK_BOT_FORM.ackReactionEnabled) n++;
    if (ackReactionEmoji !== DEFAULT_NEW_LARK_BOT_FORM.ackReactionEmoji) n++;
    if (
      reactionConfirmation.enabled !== DEFAULT_LARK_REACTION_CONFIRMATION.enabled
      || reactionConfirmation.targetScope !== DEFAULT_LARK_REACTION_CONFIRMATION.targetScope
      || reactionConfirmation.ackReply !== DEFAULT_LARK_REACTION_CONFIRMATION.ackReply
    ) n++;
    if (showQueuedCard !== DEFAULT_NEW_LARK_BOT_FORM.showQueuedCard) n++;
    if (mentionOnProgressCard !== DEFAULT_NEW_LARK_BOT_FORM.mentionOnProgressCard) n++;
    if (pushIntervalMs !== DEFAULT_NEW_LARK_BOT_FORM.pushIntervalMs) n++;
    if (traceLimit !== String(defaultLarkTraceLimit)) n++;
    if (queuedSteerMode !== DEFAULT_NEW_LARK_BOT_FORM.queuedSteerMode) n++;
    if (queuedSteerFallbackToInterrupt !== DEFAULT_NEW_LARK_BOT_FORM.queuedSteerFallbackToInterrupt) n++;
    if (webBaseUrl.trim()) n++;
    if (JSON.stringify(turnSync) !== JSON.stringify(DEFAULT_LARK_TURN_SYNC)) n++;
    return n;
  }, [quietReply, soloGroupAutoWake, reactionResponseEnabled, ackReactionEnabled, ackReactionEmoji, reactionConfirmation, showQueuedCard, mentionOnProgressCard, pushIntervalMs, traceLimit, queuedSteerMode, queuedSteerFallbackToInterrupt, webBaseUrl, turnSync]);
  const projectBindingsCustomizedCount =
    (projectRootDir.trim() ? 1 : 0)
    + (projectOwnerOpenId.trim() ? 1 : 0)
    + ((botProjectBindings.data?.bindings?.length ?? 0) > 0 ? 1 : 0);
  const superagentCustomizedCount = useMemo(() => {
    let n = 0;
    if (superagent.defaultMode !== DEFAULT_LARK_SUPERAGENT.defaultMode) n++;
    if (superagent.deliveryFormat !== DEFAULT_LARK_SUPERAGENT.deliveryFormat) n++;
    if (superagent.orchestratorReplyMode !== DEFAULT_LARK_SUPERAGENT.orchestratorReplyMode) n++;
    if (superagent.subtaskVisibility !== DEFAULT_LARK_SUPERAGENT.subtaskVisibility) n++;
    if (superagent.threadCollapse !== DEFAULT_LARK_SUPERAGENT.threadCollapse) n++;
    return n;
  }, [superagent]);
  const authDomainCustomizedCount = (authForm.authMode === 'client_assertion' ? 1 : 0) + (authForm.domain.trim() ? 1 : 0) + (authForm.oauthBaseUrl.trim() ? 1 : 0);
  const agentAdvCustomizedCount = (preInjectPrompt.trim() ? 1 : 0) + (groupToolsEnabled !== DEFAULT_NEW_LARK_BOT_FORM.groupToolsEnabled ? 1 : 0) + (groupToolsAllowSend !== DEFAULT_NEW_LARK_BOT_FORM.groupToolsAllowSend ? 1 : 0);
  const gateAdvCustomizedCount = (gateEnabled ? 1 : 0) + (hardGateEnabled ? 1 : 0) + (highRiskPattern.trim() ? 1 : 0) + (highRiskAllowedUserNames.length > 0 ? 1 : 0);

  const selectedAgent = agents.find(agent => agent.id === defaultAgentId);
  const listeningDisabledCopy = useMemo(
    () => formatLarkListeningDisabledCopy(config.data?.listeningDisabledSource, locale),
    [config.data?.listeningDisabledSource, locale]
  );

  const pipelineSteps = useMemo(() => [
    {
      id: 'receive',
      role: 'receive' as const,
      label: L('谁来收', 'Receiver'),
      value: name.trim() || appId.trim() || L('未填 App ID', 'No App ID'),
      status: (!authReady
        ? 'blocker'
        : config.data?.listeningDisabled || !listening
          ? 'warn'
          : 'ok') as 'ok' | 'warn' | 'blocker',
      hint: !authReady
        ? L('凭据未就绪 · 点击前往填写', 'Credentials missing · Click to fill')
        : config.data?.listeningDisabled
          ? listeningDisabledCopy.botPipelineHint
          : !listening
            ? L('监听开关已关闭', 'Listening toggle off')
            : current?.activeListening
              ? L(`WS 长连接在线 · ${authForm.authMode === 'client_assertion' ? 'JWT' : 'Secret'}`, `WS Connected · ${authForm.authMode === 'client_assertion' ? 'JWT' : 'Secret'}`)
              : L('监听已开 · 保存后建立长连接', 'Listening on · Connects on save'),
      onClick: () => {
        setStep(1);
        scrollToSettingsField('lark-bot-connection');
      }
    },
    {
      id: 'route',
      role: 'route' as const,
      label: L('进哪聊', 'Session Route'),
      value: sessionRoute === 'main'
        ? L('发送给主会话', 'Main Session')
        : groupSessionScope === 'chat'
          ? L('同群共享会话', 'Shared Group Chat')
          : groupSessionScope === 'per_turn'
            ? L('每轮新开会话', 'New Session per Turn')
            : L('按发送人隔离', 'Isolated per Sender'),
      status: (sessionRoute === 'main' && !hasMainSession
        ? (mainRouteFallback === 'reject' ? 'blocker' : 'warn')
        : 'ok') as 'ok' | 'warn' | 'blocker',
      hint: sessionRoute === 'main'
        ? !hasMainSession
          ? mainRouteFallback === 'reject'
            ? L('未认领主会话 · 当前无主会话将拒绝', 'No Main Session · Turns will be rejected')
            : L('未认领主会话 · 暂自动回退独立会话', 'No Main Session · Falling back to isolated')
          : L(`汇入主会话（${companion.name}）· 白名单/本人专属`, `Routes to Main Session (${companion.name}) · Allowlist/Owner only`)
        : workspace.trim()
          ? L(`工作区：${compactWorkspaceHint(workspace)}`, `Workspace: ${compactWorkspaceHint(workspace)}`)
          : L(`目录：${compactWorkspaceHint(defaultWorkspace) || '宿主机运行目录'}`, `Dir: ${compactWorkspaceHint(defaultWorkspace) || 'Host cwd'}`),
      onClick: () => {
        setStep(2);
        scrollToSettingsField('lark-session-route');
      }
    },
    {
      id: 'reply',
      role: 'reply' as const,
      label: L('谁来回', 'Responder'),
      value: selectedAgent?.name ?? (defaultAgentId || L('未绑定默认 Agent', 'No Default Agent')),
      status: (!defaultAgentId || (current && !current.setupComplete) ? 'warn' : 'ok') as 'ok' | 'warn',
      hint: `${defaultModel ? `${formatModelDisplayId(defaultModel)} · ` : ''}${quietReply ? L('安静终稿', 'Quiet Final') : L('Trace 过程卡', 'Trace Cards')}${groupMainReplyMode === 'thread' ? L(' · 主流自动建话题', ' · Auto-New Thread') : ''}${superagent.defaultMode !== 'off' ? L(` · SuperAgent ${superagent.defaultMode === 'on' ? '常开' : '单轮'}`, ` · SuperAgent ${superagent.defaultMode === 'on' ? 'On' : 'Once'}`) : ''}${gateEnabled ? L(' · 已启门禁', ' · Gated') : ''}`,
      onClick: () => {
        setStep(2);
        scrollToSettingsField('lark-default-agent');
      }
    }
  ], [L, name, appId, authReady, config.data?.listeningDisabled, listeningDisabledCopy.botPipelineHint, listening, current, authForm.authMode, sessionRoute, mainRouteFallback, hasMainSession, companion.name, groupSessionScope, groupMainReplyMode, workspace, defaultWorkspace, selectedAgent?.name, defaultAgentId, defaultModel, quietReply, superagent.defaultMode, gateEnabled]);

  const formContent = (
    <div
      className={embedded
        ? 'flex min-h-0 flex-1 flex-col overflow-hidden'
        : 'ui-dialog flex h-[100dvh] w-full max-w-none flex-col overflow-hidden rounded-none border-0 border-zinc-200 bg-white shadow-[0_20px_64px_rgba(24,24,27,.18)] sm:h-auto sm:max-h-[calc(100dvh-2rem)] sm:max-w-[680px] sm:rounded-[14px] sm:border'}
    >
      {!embedded && (
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-y-2 border-b border-zinc-100 px-3.5 py-2.5 sm:px-4 sm:py-3">
          <div className="min-w-0">
            <h2 className="text-[16px] font-semibold text-zinc-900">{L("飞书机器人", "Lark Bots")}</h2>
            <p className="mt-0.5 truncate text-[12px] text-zinc-500">{L("每个机器人拥有独立工作区、会话与表情触发规则", "Each bot has its own workspace, sessions, and emoji trigger rules")}</p>
          </div>
          <div className="col-span-2 row-start-2 flex min-w-0 flex-wrap items-center justify-start gap-1.5 sm:justify-end sm:gap-0.5">
            {onOpenRegexTriggers && <button type="button" onClick={onOpenRegexTriggers} className="flex h-10 items-center gap-1.5 whitespace-nowrap rounded-xl border border-zinc-200 bg-zinc-50 px-3 text-[12.5px] font-medium text-zinc-700 transition-colors hover:bg-zinc-100 hover:text-zinc-900 sm:h-8 sm:rounded-lg sm:px-2.5 sm:text-[12px]"><Regex size={13}/>{L("正则唤起 / 智能值守", "Regex / Smart Watch")}</button>}
            <a href="https://open.larkoffice.com/app" target="_blank" rel="noreferrer" className="flex h-10 items-center gap-1.5 whitespace-nowrap rounded-xl px-2.5 text-[12.5px] font-medium text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400/50 sm:h-8 sm:rounded-lg sm:text-[12px]">{L("飞书开发者后台", "Lark Open Platform")}<ExternalLink size={12}/></a>
            <a href="https://open.larkoffice.com/page/launcher?from=backend_oneclick" target="_blank" rel="noreferrer" className="flex h-10 items-center gap-1.5 whitespace-nowrap rounded-xl px-2.5 text-[12.5px] font-medium text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400/50 sm:h-8 sm:rounded-lg sm:text-[12px]">{L("快速创建机器人", "Quick Create Bot")}<ExternalLink size={12}/></a>
            <button type="button" onClick={() => setRegistrationOpen(true)} disabled={!config.data || save.isPending} className="flex h-10 items-center gap-1.5 whitespace-nowrap rounded-xl border border-zinc-200 bg-white px-3 text-[12.5px] font-medium text-zinc-700 transition-colors hover:bg-zinc-100 disabled:opacity-40 sm:h-8 sm:rounded-lg sm:border-transparent sm:bg-transparent sm:px-2.5 sm:text-[12px]">{L("扫码创建机器人", "Scan QR to Create Bot")}<Plus size={12}/></button>
          </div>
          <span className="col-start-2 row-start-1 ml-1"><IconButton label={L("关闭", "Close")} onClick={requestClose}><X size={16}/></IconButton></span>
        </div>
      )}

      {/* 单一紧凑机器人切换、全局表情触发入口与快捷创建条（消除双层顶栏堆叠） */}
      <div data-testid="lark-bot-switcher" className="flex shrink-0 items-center gap-1.5 border-b border-zinc-100 bg-zinc-50/50 px-3.5 py-2 sm:px-6">
        <div className="composer-toolbar-scroll flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto pr-2 no-scrollbar sm:gap-1 sm:pr-0">
          {config.data?.bots.length
            ? config.data.bots.map(bot => <button key={bot.appId} type="button" onClick={() => selectBotGuarded(bot.appId, bot.setupComplete ? 1 : 2)} className={`ui-press flex h-11 max-w-[230px] shrink-0 items-center gap-1.5 rounded-xl px-3 text-[13px] font-medium transition-colors touch-manipulation sm:h-8 sm:max-w-[250px] sm:rounded-lg sm:px-2.5 sm:text-[12px] ${activeView === 'bot' && selectedAppId === bot.appId ? 'bg-white text-zinc-900 shadow-sm ring-1 ring-zinc-200' : 'text-zinc-600 hover:bg-white/70 hover:text-zinc-800 sm:text-zinc-500'}`}>{bot.avatarUrl ? <BotAvatar url={bot.avatarUrl} size={15} className="h-[15px] w-[15px] shrink-0 rounded-sm object-cover sm:h-[13px] sm:w-[13px]"/> : <Bot size={14} className="shrink-0 sm:h-[13px] sm:w-[13px]"/>}<span title={bot.name} className="min-w-0 max-w-28 truncate sm:max-w-32">{bot.tabLabel}</span>{bot.setupComplete ? <span className="flex shrink-0 items-center gap-0.5 rounded bg-emerald-50 px-1.5 py-0.5 text-[11px] font-medium text-emerald-700 sm:px-1 sm:text-[11px]"><Check size={10} className="sm:h-[9px] sm:w-[9px]"/><span className="hidden sm:inline">{L("已配置", "Configured")}</span></span> : <span className="shrink-0 rounded bg-amber-100 px-1.5 py-0.5 text-[11px] text-amber-700 sm:px-1 sm:text-[11px]">{L("待配置", "Setup")}</span>}{bot.activeListening && <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-500 sm:h-1.5 sm:w-1.5"/>}</button>)
            : !config.isLoading && <span className="truncate px-1 text-[12px] text-zinc-400">{activeView !== 'bot' ? L("尚未添加机器人", "No bots added yet") : L("填写下方凭证即可添加首个机器人", "Fill in credentials below to add your first bot")}</span>}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <span aria-hidden="true" className="h-4 w-px shrink-0 bg-zinc-200/90"/>
          <button
            type="button"
            data-testid="lark-reaction-trigger-tab"
            aria-pressed={activeView === 'reaction-trigger'}
            onClick={() => openReactionTriggerGuarded()}
            className={`ui-press flex h-11 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl border px-2.5 text-[13px] font-medium transition-colors touch-manipulation sm:h-8 sm:rounded-lg sm:px-2.5 sm:text-[12px] ${
              activeView === 'reaction-trigger'
                ? 'border-zinc-300 bg-white text-zinc-900 shadow-sm ring-1 ring-zinc-200/80'
                : 'border-transparent bg-transparent text-zinc-600 hover:bg-white/80 hover:text-zinc-900'
            }`}
          >
            <Sparkles size={13} className={activeView === 'reaction-trigger' ? 'text-accent' : 'text-zinc-400'}/>
            <span className="sm:hidden">{L("表情触发", "Reactions")}</span>
            <span className="hidden sm:inline">{L("表情触发", "Emoji Trigger")}</span>
            {reactionTabStatus !== 'off' && (
              <span
                aria-hidden="true"
                className={`h-2 w-2 shrink-0 rounded-full sm:h-1.5 sm:w-1.5 ${
                  reactionTabStatus === 'ok' ? 'bg-emerald-500' : 'bg-amber-500'
                }`}
              />
            )}
          </button>
          <button
            type="button"
            data-testid="lark-listener-pipeline-tab"
            aria-pressed={activeView === 'listener-pipeline'}
            onClick={openListenerPipelineGuarded}
            className={`ui-press flex h-11 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl border px-2.5 text-[13px] font-medium transition-colors touch-manipulation sm:h-8 sm:rounded-lg sm:px-2.5 sm:text-[12px] ${
              activeView === 'listener-pipeline'
                ? 'border-zinc-300 bg-white text-zinc-900 shadow-sm ring-1 ring-zinc-200/80'
                : 'border-transparent bg-transparent text-zinc-600 hover:bg-white/80 hover:text-zinc-900'
            }`}
          >
            <Radio size={13} className={activeView === 'listener-pipeline' ? 'text-accent' : 'text-zinc-400'}/>
            <span className="sm:hidden">{L("链路", "Links")}</span>
            <span className="hidden sm:inline">{L("监听链路", "Listener Links")}</span>
            {listenerTabStatus !== 'off' && (
              <span
                aria-hidden="true"
                className={`h-2 w-2 shrink-0 rounded-full sm:h-1.5 sm:w-1.5 ${
                  listenerTabStatus === 'ok' ? 'bg-emerald-500' : 'bg-amber-500'
                }`}
              />
            )}
          </button>
          {embedded && (
            <>
              <a href="https://open.larkoffice.com/app" target="_blank" rel="noreferrer" className="hidden h-8 items-center gap-1 whitespace-nowrap rounded-lg px-2 text-[12px] text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 lg:inline-flex">{L("开发者后台", "Console")}<ExternalLink size={11}/></a>
              <button type="button" onClick={() => setRegistrationOpen(true)} disabled={!config.data || save.isPending} className="ui-press hidden h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-zinc-200 bg-white px-2.5 text-[12px] font-medium text-zinc-700 transition-colors hover:bg-zinc-50 disabled:opacity-40 sm:inline-flex">{L("扫码创建", "Scan QR")}</button>
            </>
          )}
          <button type="button" data-testid="lark-add-bot-btn" onClick={() => selectBotGuarded('', 1)} className={`ui-press flex h-11 shrink-0 items-center gap-1 rounded-xl border px-3 text-[13px] font-medium transition-colors touch-manipulation sm:h-8 sm:rounded-lg sm:px-2.5 sm:text-[12px] ${activeView === 'bot' && selectedAppId === '' ? 'border-zinc-300 bg-white text-zinc-900 shadow-sm' : 'border-zinc-200/80 bg-white text-zinc-700 hover:bg-zinc-50 hover:text-zinc-900'}`}><Plus size={14} className="sm:h-[13px] sm:w-[13px]"/><span className="sm:hidden">{L("新增", "Add")}</span><span className="hidden sm:inline">{L("新增机器人", "Add Bot")}</span></button>
        </div>
      </div>

      {activeView === 'reaction-trigger' ? (
        <LarkReactionTriggerPanel
          larkConfig={config.data}
          larkConfigPending={config.isPending}
          initialAppId={reactionTargetAppId}
          embedded={embedded}
          onClose={requestClose}
          onOpenBot={(targetId, targetStep, options) => selectBotGuarded(targetId, targetStep, options)}
          onOpenListenerPipeline={openListenerPipelineGuarded}
        />
      ) : activeView === 'listener-pipeline' ? (
        <LarkListenerPipelinePanel
          larkConfig={config.data}
          larkConfigPending={config.isPending}
          embedded={embedded}
          onOpenBot={(targetId, targetStep, options) => selectBotGuarded(targetId, targetStep, options)}
          onOpenReactionTrigger={targetId => openReactionTriggerGuarded(targetId)}
        />
      ) : (
      <form
        noValidate
        onSubmit={event => {
          event.preventDefault();
          if (!canSave) {
            setSubmitAttempted(true);
            locateFirstInvalidField();
            return;
          }
          setSubmitAttempted(false);
          setSavedBanner(undefined);
          if (advancesToAgentStep) setStep(2);
          else save.mutate();
        }}
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 sm:px-6 sm:py-5">
        <div className={embedded ? 'mx-auto max-w-3xl space-y-3.5' : 'space-y-3.5'}>
        <DeferredMount placeholder={<div className="min-h-[320px]"><DeferredSkeleton/></div>}>
        {config.isLoading ? <div className="space-y-2.5"><div className="h-11 ui-skeleton rounded-md bg-zinc-100 sm:h-9"/><div className="h-11 ui-skeleton rounded-md bg-zinc-100 sm:h-9"/><div className="h-11 ui-skeleton rounded-md bg-zinc-100 sm:h-9"/></div> : <>
          {/* 极简单行链路条：谁来收 → 进哪聊 → 谁来回 */}
          <SettingsPipelineStrip steps={pipelineSteps}/>

          <SlidingSegmented
            ariaLabel={L("飞书配置步骤", "Lark setup steps")}
            value={String(step)}
            onChange={next => setStep(next === '2' ? 2 : 1)}
            size="md"
            className="mb-1"
            itemClassName="h-11 py-2 text-[13px] sm:h-8 sm:text-[12px]"
            options={[
              {
                value: '1',
                label: (
                  <>
                    <span className={`inline-grid h-4 w-4 shrink-0 place-items-center rounded-full text-[11px] font-semibold transition-colors ${step === 1 ? 'bg-zinc-900 text-white' : 'bg-zinc-200 text-zinc-600'}`}>1</span>
                    <span className="truncate">{L("连接飞书", "Connect Lark")}</span>
                    {step1Errors.length > 0 && (
                      <span data-testid="lark-step1-error-badge" className="ml-0.5 inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-red-500 px-1 text-[10px] font-semibold text-white">
                        {step1Errors.length}
                      </span>
                    )}
                  </>
                )
              },
              {
                value: '2',
                disabled: !current && !larkStageValid,
                label: (
                  <>
                    <span className={`inline-grid h-4 w-4 shrink-0 place-items-center rounded-full text-[11px] font-semibold transition-colors ${step === 2 ? 'bg-zinc-900 text-white' : 'bg-zinc-200 text-zinc-600'}`}>2</span>
                    <span className="truncate">{L("绑定 AI 与安全", "Agent & Safety")}</span>
                    {!advancesToAgentStep && step2Errors.length > 0 && (
                      <span data-testid="lark-step2-error-badge" className="ml-0.5 inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-red-500 px-1 text-[10px] font-semibold text-white">
                        {step2Errors.length}
                      </span>
                    )}
                  </>
                )
              }
            ]}
          />

          {step === 1 ? (
            <div className="space-y-3.5">
              {/* 已配置机器人头像与昵称同步卡片 */}
              {current && (
                <SettingsCard padding="sm" variant="subtle" className="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
                  <div className="flex min-w-0 items-center gap-2.5">
                    {current.avatarUrl ? (
                      <BotAvatar url={current.avatarUrl} size={20} className="h-10 w-10 shrink-0 rounded-lg border border-zinc-200 bg-white object-cover sm:h-9 sm:w-9"/>
                    ) : (
                      <div className="grid h-10 w-10 shrink-0 place-items-center rounded-lg border border-zinc-200 bg-white text-zinc-500 sm:h-9 sm:w-9">
                        <Bot size={18}/>
                      </div>
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[14px] font-medium text-zinc-900 sm:text-[13px]">{current.name}</div>
                      <div className="truncate font-mono text-[11.5px] text-zinc-500 sm:text-[11px]">{current.appId}</div>
                    </div>
                  </div>
                  <button
                    type="button"
                    data-testid="lark-bot-sync-profile"
                    disabled={syncProfile.isPending || save.isPending}
                    onClick={() => syncProfile.mutate(current.appId)}
                    className="ui-press flex h-11 w-full shrink-0 items-center justify-center gap-1.5 rounded-xl border border-zinc-300 bg-white px-3 text-[13px] font-medium text-zinc-700 transition-colors hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-45 sm:h-8 sm:w-auto sm:rounded-lg sm:px-2.5 sm:text-[12px]"
                  >
                    <RefreshCw size={13} className={`${syncProfile.isPending ? 'animate-spin' : ''} sm:h-3 sm:w-3`}/>
                    {syncProfile.isPending ? L("同步中…", "Syncing…") : L("同步头像与昵称", "Sync Avatar & Name")}
                  </button>
                </SettingsCard>
              )}

              {/* Step 1 首屏核心 4 项：启用监听 / 名称 / App ID / App Secret */}
              <SettingsCard padding="none" fieldId="lark-credentials" className="overflow-hidden">
                <div data-settings-field="lark-listening">
                  <SettingRow
                    inline
                    className={config.data?.listeningDisabled || !larkCredentialsReady ? 'opacity-60' : ''}
                    title={L("启用长连接监听", "Enable Long-Connection Listener")}
                    description={
                      config.data?.listeningDisabled
                        ? listeningDisabledCopy.botToggleDescription
                        : !larkCredentialsReady
                          ? L("请先填写下方飞书应用凭证", "Fill in Lark app credentials below first")
                          : current?.activeListening
                            ? L("WebSocket 长连接在线，实时接收消息与表情事件", "WebSocket long-connection online; receiving messages & reactions")
                            : L("使用 WebSocket 长连接接收群消息、私聊与表情触发事件", "Receive group messages, DMs, and reaction events over WebSocket")
                    }
                  >
                    <div className="flex items-center gap-2">
                      {current?.activeListening && (
                        <SettingsStatusPill tone="ok" dot size="xs">{L('在线', 'Online')}</SettingsStatusPill>
                      )}
                      <Switch
                        className="shrink-0"
                        size="small"
                        aria-label={L("启用长连接监听", "Enable Long-Connection Listener")}
                        checked={listening && !config.data?.listeningDisabled}
                        disabled={config.data?.listeningDisabled || !larkCredentialsReady}
                        onChange={() => setListening(value => !value)}
                      />
                    </div>
                  </SettingRow>
                </div>

                <div className="space-y-3 border-t border-zinc-100 p-4" data-settings-field="lark-bot-connection">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="block" data-settings-field="lark-app-id" data-validation-field="lark-app-id">
                      <span className="text-[12px] font-medium text-zinc-700">
                        App ID
                        <RequiredMark />
                      </span>
                      <Input
                        size="large"
                        aria-required="true"
                        status={submitAttempted && !appId.trim() ? 'error' : undefined}
                        value={appId}
                        onChange={event => { setAppId(event.target.value); setName(''); }}
                        placeholder="cli_xxx"
                        autoComplete="off"
                        className="mt-1.5 font-mono text-[16px] sm:text-[12px]"
                      />
                      {submitAttempted && !appId.trim() && (
                        <InlineFieldError message={L("请填写飞书应用 App ID（如 cli_xxx）", "Enter Lark App ID (e.g., cli_xxx)")} testId="lark-app-id-error"/>
                      )}
                    </label>
                    <label className="block">
                      <span className="text-[12px] font-medium text-zinc-700">{L("机器人显示名称", "Bot Name")}</span>
                      <Input
                        size="large"
                        value={name}
                        readOnly
                        variant="filled"
                        placeholder={L("校验凭证后自动识别", "Auto-detected after verifying credentials")}
                        className="mt-1.5 font-mono text-[16px] sm:text-[12px]"
                      />
                    </label>
                  </div>

                  {authForm.authMode === 'app_secret' ? (
                    <label className="block" data-settings-field="lark-app-secret" data-validation-field="lark-app-secret">
                      <span className="flex items-center justify-between gap-2 text-[12px] font-medium text-zinc-700">
                        <span>
                          App Secret
                          {!hasSavedAppSecret(current) && <RequiredMark />}
                        </span>
                        {hasSavedAppSecret(current) && (
                          <SettingsStatusPill tone="ok" size="xs">{L("已保存 · 留空不变", "Saved · blank keeps")}</SettingsStatusPill>
                        )}
                      </span>
                      <Input.Password
                        size="large"
                        aria-required={!hasSavedAppSecret(current) || undefined}
                        status={submitAttempted && !hasSavedAppSecret(current) && !authForm.appSecret.trim() ? 'error' : undefined}
                        value={authForm.appSecret}
                        onChange={event => updateAuthForm({ appSecret: event.target.value })}
                        visibilityToggle={{ visible: showSecret, onVisibleChange: setShowSecret }}
                        iconRender={visible => visible ? <EyeOff size={13}/> : <Eye size={13}/>}
                        placeholder={hasSavedAppSecret(current) ? L("已保存（留空则保持不变）", "Saved (leave blank to keep)") : L("输入 App Secret", "Enter App Secret")}
                        autoComplete="new-password"
                        className="mt-1.5 font-mono text-[16px] sm:text-[12px]"
                      />
                      {submitAttempted && !hasSavedAppSecret(current) && !authForm.appSecret.trim() && (
                        <InlineFieldError message={L("请填写飞书应用 App Secret", "Enter Lark App Secret")} testId="lark-app-secret-error"/>
                      )}
                    </label>
                  ) : (
                    <div
                      data-validation-field="lark-jwt-credential"
                      className="space-y-2.5 rounded-xl border border-blue-200/80 bg-blue-50/45 px-3.5 py-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-blue-900">
                        <span className="font-medium">{L("无密钥 RFC 7523（Client Assertion / JWT）必填凭据", "Keyless RFC 7523 (Client Assertion / JWT) Required Credential")}</span>
                        <button
                          type="button"
                          onClick={() => setAuthDomainOpen(true)}
                          className="font-semibold text-accent underline-offset-2 hover:underline"
                        >
                          {L("更多 JWT 高级项", "More JWT options")}
                        </button>
                      </div>
                      {authForm.assertionProviderType === 'exec' ? (
                        <label className="block">
                          <span className="text-[12px] font-medium text-zinc-700">
                            {L("可执行命令", "Executable Command")}
                            <RequiredMark />
                          </span>
                          <Input
                            size="large"
                            aria-required="true"
                            status={submitAttempted && !authForm.execCommand.trim() ? 'error' : undefined}
                            value={authForm.execCommand}
                            onChange={event => updateAuthForm({ execCommand: event.target.value })}
                            placeholder="/usr/local/bin/lark-assertion-helper"
                            autoComplete="off"
                            className="mt-1.5 font-mono text-[16px] sm:text-[12px]"
                          />
                          {submitAttempted && !authForm.execCommand.trim() && (
                            <InlineFieldError message={L("请填写签发 JWT 断言的可执行命令路径", "Enter executable command path for JWT assertion")} testId="lark-jwt-error"/>
                          )}
                        </label>
                      ) : authForm.privateKeySource === 'pem' ? (
                        <label className="block">
                          <span className="flex items-center justify-between gap-2 text-[12px] font-medium text-zinc-700">
                            <span>
                              {L("内联 PEM 私钥", "Inline PEM Private Key")}
                              {!hasSavedPrivateKeyPem(current) && <RequiredMark />}
                            </span>
                            {hasSavedPrivateKeyPem(current) && (
                              <SettingsStatusPill tone="ok" size="xs">{L("已保存 · 留空不变", "Saved · blank keeps")}</SettingsStatusPill>
                            )}
                          </span>
                          <Input.TextArea
                            rows={3}
                            aria-required={!hasSavedPrivateKeyPem(current) || undefined}
                            status={submitAttempted && !hasSavedPrivateKeyPem(current) && !authForm.privateKeyPem.trim() ? 'error' : undefined}
                            value={authForm.privateKeyPem}
                            onChange={event => updateAuthForm({ privateKeyPem: event.target.value })}
                            placeholder={hasSavedPrivateKeyPem(current) ? L("已保存（粘贴新 PEM 可覆盖）", "Saved (paste new PEM to replace)") : "-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"}
                            className="mt-1.5 font-mono text-[16px] sm:text-[12px]"
                          />
                          {submitAttempted && !hasSavedPrivateKeyPem(current) && !authForm.privateKeyPem.trim() && (
                            <InlineFieldError message={L("请粘贴 PEM 私钥内容，或在下方切换为文件路径", "Paste PEM private key or switch to file path below")} testId="lark-jwt-error"/>
                          )}
                        </label>
                      ) : (
                        <label className="block">
                          <span className="text-[12px] font-medium text-zinc-700">
                            {L("PEM 私钥文件路径", "PEM Private Key Path")}
                            <RequiredMark />
                          </span>
                          <Input
                            size="large"
                            aria-required="true"
                            status={submitAttempted && !authForm.privateKeyPath.trim() ? 'error' : undefined}
                            value={authForm.privateKeyPath}
                            onChange={event => updateAuthForm({ privateKeyPath: event.target.value })}
                            placeholder="/path/to/lark-private-key.pem"
                            autoComplete="off"
                            className="mt-1.5 font-mono text-[16px] sm:text-[12px]"
                          />
                          {submitAttempted && !authForm.privateKeyPath.trim() && (
                            <InlineFieldError message={L("请填写宿主机 PEM 私钥文件绝对路径", "Enter host PEM private key file path")} testId="lark-jwt-error"/>
                          )}
                        </label>
                      )}
                    </div>
                  )}

                  <button
                    type="button"
                    disabled={!authReady || inspect.isPending}
                    onClick={() => inspect.mutate()}
                    className="ui-press flex h-11 w-full items-center justify-center gap-2 rounded-xl border border-zinc-300 bg-white text-[13px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-40 sm:h-9 sm:rounded-lg sm:text-[12px]"
                  >
                    {inspect.isPending ? <RefreshCw size={13} className="animate-spin"/> : <Bot size={14} className="sm:h-3 sm:w-3"/>}
                    <span>{L("校验凭证并识别机器人名称", "Verify credentials and detect bot name")}</span>
                  </button>
                </div>
              </SettingsCard>

              {/* Step 1 折叠高级区 #1：飞书消息呈现、卡片与同步 */}
              <SettingsDisclosureSection
                groupId="lark-display-advanced"
                icon={SlidersHorizontal}
                title={L('飞书消息呈现、卡片与同步', 'Lark Messages, Cards & Sync')}
                description={L('静默终稿、自动贴确认表情、表情确认、排队卡片、心跳频率、详情跳转域名与非飞书轮次同步。', 'Quiet reply, arrival ack emoji, emoji confirmation, queued card, push interval, card details URL & non-Lark turn sync.')}
                open={displayOpen}
                onOpenChange={setDisplayOpen}
                customizedCount={displayCustomizedCount}
                summaryChips={[
                  quietReply ? L('静默终稿', 'Quiet Reply') : L('Trace 过程卡', 'Trace Cards'),
                  ackReactionEnabled
                    ? L(`确认表情 ${ackReactionEmoji}`, `Ack ${ackReactionEmoji}`)
                    : L('确认表情关', 'Ack Off'),
                  reactionResponseEnabled ? L('表情回应开', 'Reactions On') : L('表情回应关', 'Reactions Off'),
                  summarizeLarkTurnSync(turnSync)
                ]}
              >
                <div className="space-y-3.5">
                  <div className="overflow-hidden rounded-xl border border-zinc-200 bg-white" data-settings-field="lark-trace-display">
                    <div data-settings-field="lark-quiet-reply" className="scroll-mt-4">
                    <SettingRow inline title={L("静默回复（不显示 trace 卡片）", "Quiet Reply (hide trace cards)")} description={L("不发送 trace 卡片，任务结束时由服务自动把最终回复以文本发送到会话；Agent 会被提示如何在本模式下 @ 他人。", "Skips live trace cards and sends only the final plain reply when done.")}>
                      <Switch className="shrink-0" size="small" checked={quietReply} onChange={() => setQuietReply(value => !value)}/>
                    </SettingRow>
                    </div>
                    <div data-settings-field="lark-solo-group-auto-wake" className="scroll-mt-4">
                    <SettingRow inline title={L("单人群聊免 @ 自动唤醒", "Auto-wake in 1-person groups without @mention")} description={L("默认开启（群内仅 1 名人类成员且消息未 @ 他人时免 @ 自动响应）。关闭后所有群聊均需 @ 机器人唤醒。", "On by default (auto-responds in groups with only 1 human member when nobody else is @mentioned). Turn off to require @mention in all groups.")}>
                      <Switch className="shrink-0" size="small" checked={soloGroupAutoWake} onChange={() => setSoloGroupAutoWake(value => !value)}/>
                    </SettingRow>
                    </div>
                    <div data-settings-field="lark-ack-reaction" className="scroll-mt-4 border-t border-zinc-100">
                      <SettingRow
                        inline
                        title={L("收到消息自动贴确认表情", "Auto-React on Message Arrival")}
                        description={L("开启后，收到消息会贴下方选定的单个固定确认表情（卡片发出后自动撤回，静默模式保留）；关闭后不再主动贴表情，不影响入站「表情确认」与「表情触发」。", "When on, adds the single fixed emoji below on arrival (revoked once the reply card posts, or kept in Quiet Reply). Turning off stops outbound acks without affecting inbound Confirmation or Emoji Trigger.")}
                      >
                        <Switch
                          className="shrink-0"
                          size="small"
                          data-testid="lark-ack-reaction-enabled-switch"
                          aria-label={L("收到消息自动贴确认表情", "Auto-React on Message Arrival")}
                          checked={ackReactionEnabled}
                          onChange={checked => setAckReactionEnabled(checked)}
                        />
                      </SettingRow>
                      {ackReactionEnabled && (
                        <SettingRow
                          title={L("收到消息确认表情", "Arrival Ack Emoji")}
                          description={L("选择收到消息时固定贴的飞书表情；支持搜索常用表情或输入自定义飞书 emoji_type 代码。", "Pick the fixed Lark emoji added on arrival; search presets or enter any valid Lark emoji_type code.")}
                        >
                          <div className="w-full sm:w-[280px]" data-testid="lark-ack-reaction-emoji-field">
                            <ReactionEmojiPicker
                              value={ackReactionEmoji}
                              onChange={code => setAckReactionEmoji(normalizeLarkAckEmojiForm(code))}
                              allowEmpty={false}
                              searchable
                              className=""
                              testId="lark-ack-reaction-emoji-picker"
                              ariaLabel={L("收到消息确认表情", "Arrival Ack Emoji")}
                            />
                          </div>
                        </SettingRow>
                      )}
                    </div>
                    <div data-settings-field="lark-reaction-confirmation" className="scroll-mt-4 border-t border-zinc-100">
                      <SettingRow
                        inline
                        title={L("表情回应与交互确认", "Emoji Reactions & Confirmation")}
                        description={L("开启后，接收该机器人的入站表情事件（供下方「表情确认」与该机器人独立的「表情触发」规则共用）；与上方「收到消息自动贴确认表情」互不影响。", "When on, receives inbound reaction events for both confirmation below and this bot's own Emoji Trigger rules; independent from Auto-React on Arrival above.")}
                      >
                        <Switch className="shrink-0" size="small" aria-label={L("表情回应", "Emoji Reactions")} checked={reactionResponseEnabled} onChange={() => setReactionResponseEnabled(value => !value)}/>
                      </SettingRow>
                      {reactionResponseEnabled && (
                        <>
                          <SettingRow
                            inline
                            title={L("启用机器人消息表情确认", "Confirm Bot Messages via Emoji")}
                            description={L("用 👍/OK/👎 等表情快速确认或拒绝本机器人的确认卡片与回复消息；不影响人类消息。", "React with 👍/OK/👎 on this bot's confirmation cards or replies to confirm or reject; does not fire on human messages.")}
                          >
                            <Switch
                              className="shrink-0"
                              size="small"
                              aria-label={L("启用机器人消息表情确认", "Confirm Bot Messages via Emoji")}
                              checked={reactionConfirmation.enabled}
                              onChange={checked => setReactionConfirmation(prev => ({ ...prev, enabled: checked }))}
                            />
                          </SettingRow>
                          {reactionConfirmation.enabled && (
                            <>
                              <SettingRow
                                title={L("表情确认作用范围", "Confirmation Target Scope")}
                                description={reactionConfirmation.targetScope === 'bot_messages'
                                  ? L("作用于待确认交互卡，以及本机器人发出的近期回复消息。", "Applies to pending interactive cards and recent bot reply messages.")
                                  : L("仅作用于待确认的交互卡片（询问/操作确认/恢复卡），普通回复消息不触发确认。", "Applies only to pending interactive cards; regular bot replies are ignored.")}
                              >
                                <RowSegmented
                                  ariaLabel={L("表情确认作用范围", "Confirmation Target Scope")}
                                  value={reactionConfirmation.targetScope}
                                  onChange={value => setReactionConfirmation(prev => ({ ...prev, targetScope: value === 'pending_only' ? 'pending_only' : 'bot_messages' }))}
                                  options={[
                                    { value: 'bot_messages', label: L("回复与确认卡", "Replies & Cards") },
                                    { value: 'pending_only', label: L("仅确认卡", "Pending Cards") }
                                  ]}
                                />
                              </SettingRow>
                              <SettingRow
                                inline
                                title={L("表情确认后回复文字回执", "Send Text Ack After Confirmation")}
                                description={L("收到确认/拒绝表情后在原消息下发一条简短文字确认回执。", "Posts a short confirmation reply under the message after handling the reaction.")}
                              >
                                <Switch
                                  className="shrink-0"
                                  size="small"
                                  aria-label={L("表情确认后回复文字回执", "Send Text Ack After Confirmation")}
                                  checked={reactionConfirmation.ackReply}
                                  onChange={checked => setReactionConfirmation(prev => ({ ...prev, ackReply: checked }))}
                                />
                              </SettingRow>
                            </>
                          )}
                        </>
                      )}
                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-100 bg-zinc-50/60 px-3.5 py-2.5 text-[11.5px] leading-5 text-zinc-500 sm:px-4">
                        <span className="min-w-0 flex-1">
                          {(() => {
                            const botTrigger = current
                              ? resolveBotReactionTriggerConfig(current, reactionPolicyQuery.data?.config)
                              : undefined;
                            return L(
                              `语义说明：此处「表情确认」仅作用于本机器人消息/确认卡；本机器人的「表情触发任务」${botTrigger?.enabled ? `（已开启${botTrigger.emojis.length ? ` · ${botTrigger.emojis.join(', ')}` : ''}）` : '（当前未开启）'}按机器人独立配置，并支持在飞书内发 /reaction 快捷调整。`,
                              `Note: Confirmation here only acts on this bot's own messages/cards. This bot's independent Emoji Trigger (${botTrigger?.enabled ? `On${botTrigger.emojis.length ? ` · ${botTrigger.emojis.join(', ')}` : ''}` : 'Off'}) can also be adjusted in Lark via /reaction.`
                            );
                          })()}
                        </span>
                        <button
                          type="button"
                          data-testid="lark-jump-reaction-trigger-btn"
                          onClick={() => openReactionTriggerGuarded(current?.appId)}
                          className="inline-flex min-h-[44px] shrink-0 items-center gap-0.5 rounded-lg border border-zinc-200 bg-white px-3 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50 sm:min-h-0 sm:h-7 sm:px-2.5 sm:text-[11.5px]"
                        >
                          <span>{L("配置本机器人表情触发", "Configure Bot Emoji Trigger")}</span>
                          <ChevronRight size={12}/>
                        </button>
                      </div>
                    </div>
                    <SettingRow
                      inline
                      title={L("显示排队信息卡片", "Show Queued Status Card")}
                      description={L("默认开启：会话忙时展示排队卡片并提示前面任务数；关闭后排队阶段静默等待，进入执行后才建卡。", "On by default: shows a queued card with ahead count while busy. Turn off to stay silent while queued.")}
                    >
                      <Switch className="shrink-0" size="small" aria-label={L("显示排队信息卡片", "Show Queued Status Card")} checked={showQueuedCard} onChange={() => setShowQueuedCard(value => !value)}/>
                    </SettingRow>
                    {!quietReply && <>
                      <SettingRow inline title={L("过程卡片 @ 提及用户", "Mention User on Progress Cards")} description={L("默认关闭：仅在任务完成、失败、中断或需要确认时 @ 用户，避免执行期间反复打扰。", "Off by default: only mentions the user on terminal or confirmation cards.")}>
                        <Switch className="shrink-0" size="small" aria-label={L("过程卡片 @ 提及用户", "Mention User on Progress Cards")} checked={mentionOnProgressCard} onChange={() => setMentionOnProgressCard(value => !value)}/>
                      </SettingRow>
                      <div data-validation-field="lark-push-interval" className="scroll-mt-4">
                      <SettingRow title={L("飞书推送间隔", "Push Interval")} description={L("500-20000 ms；心跳消息的最短间隔。", "500–20000 ms; minimum interval between card updates.")}>
                        <InputNumber<number> size="middle" min={500} max={20000} step={100} status={pushIntervalValid ? undefined : 'error'} value={pushIntervalMs} onChange={value => setPushIntervalMs(value ?? 1000)} suffix="ms" className="!w-full min-[520px]:!w-40 font-mono"/>
                      </SettingRow>
                      </div>
                      <div data-settings-field="lark-trace-limit" className="scroll-mt-4">
                      <SettingRow title={L("Trace 阶段上限", "Trace Step Limit")} description={L(`默认 ${defaultLarkTraceLimit}；心跳渲染时最多保留最近 N 个执行阶段（1–200 正整数）。`, `Default ${defaultLarkTraceLimit}; keeps the last N steps (integer 1–200).`)}>
                        <div className="flex flex-col items-end gap-1">
                          <InputNumber
                            size="middle"
                            min={1}
                            max={200}
                            step={1}
                            precision={0}
                            status={traceLimitValid ? undefined : 'error'}
                            value={traceLimit === '' ? null : Number(traceLimit)}
                            onChange={value => setTraceLimit(value == null ? '' : String(value))}
                            className="!w-full min-[520px]:!w-40 font-mono"
                          />
                          {!traceLimitValid && (
                            <div data-testid="lark-trace-limit-error" className="flex items-center gap-1.5 text-[11px] text-red-600">
                              <span>{L("需填 1–200 正整数", "Enter integer 1–200")}</span>
                              <button
                                type="button"
                                onClick={() => setTraceLimit(String(defaultLarkTraceLimit))}
                                className="font-medium text-accent underline-offset-2 hover:underline"
                              >
                                {L(`恢复默认 (${defaultLarkTraceLimit})`, `Reset (${defaultLarkTraceLimit})`)}
                              </button>
                            </div>
                          )}
                        </div>
                      </SettingRow>
                      </div>
                      {showQueuedCard && <>
                        <SettingRow
                          title={L("排队卡片「引导」行为", "Queued Card \"Steer\" Behavior")}
                          description={queuedSteerMode === 'mid-turn'
                            ? L("优先通过 ACP 轮中引导直接向当前执行轮次注入新指引，不打断运行中的任务。", "Injects queued guidance into the active turn via ACP without interrupting it.")
                            : L("点击「引导」时直接打断当前执行轮次，并立刻将排队消息置顶作为新一轮执行。", "Interrupts the active turn and immediately promotes the queued message.")}
                        >
                          <RowSegmented
                            ariaLabel={L("排队卡片「引导」行为", "Queued Card \"Steer\" Behavior")}
                            value={queuedSteerMode}
                            onChange={value => {
                              const next = value === 'mid-turn' ? 'mid-turn' : 'interrupt';
                              setQueuedSteerMode(next);
                              if (next !== 'mid-turn') setQueuedSteerFallbackToInterrupt(false);
                            }}
                            options={[
                              { value: 'mid-turn', label: L("不中断注入", "Mid-turn Inject") },
                              { value: 'interrupt', label: L("打断切换", "Interrupt & Switch") }
                            ]}
                          />
                        </SettingRow>
                        {queuedSteerMode === 'mid-turn' && <SettingRow
                          inline
                          title={L("不支持轮中引导时回退打断", "Fallback to Interrupt if Unsupported")}
                          description={L("默认关闭：若底层不支持轮中引导或风控策略不一致，保持安全排队而不意外打断当前执行。", "Off by default: keeps queued safely without interrupting if unsupported.")}
                        >
                          <Switch className="shrink-0" size="small" checked={queuedSteerFallbackToInterrupt} onChange={() => setQueuedSteerFallbackToInterrupt(value => !value)}/>
                        </SettingRow>}
                      </>}
                    </>}
                  </div>
                  <div className="rounded-xl border border-zinc-200 bg-white px-4 py-3" data-settings-field="lark-web-base-url">
                    <span className="text-[12px] font-medium text-zinc-700">{L("飞书卡片详情跳转域名（Web Base URL）", "Card Details Link (Web Base URL)")} <span className="font-normal text-zinc-400">{L("可选", "Optional")}</span></span>
                    <WebBaseUrlInput value={webBaseUrl} onChange={setWebBaseUrl}/>
                    <p className="mt-1 text-[12px] leading-4 text-zinc-400">{L("配置后，飞书卡片底部会显示“查看详情”链接，指向该域名下的会话 Trace 页面。", "Adds a \"View Details\" link at the bottom of Lark cards pointing to this host.")}</p>
                  </div>
                  <div data-settings-field="lark-turn-sync">
                    <LarkTurnSyncControls value={turnSync} onChange={setTurnSync} variant="settings"/>
                  </div>
                </div>
              </SettingsDisclosureSection>

              {/* Step 1 折叠高级区 #2：JWT 无密钥鉴权与私有化域名 */}
              <SettingsDisclosureSection
                groupId="lark-auth-domain-advanced"
                icon={KeyRound}
                title={L('JWT 无密钥鉴权与私有化域名（高级）', 'JWT Keyless Auth & Custom Domains')}
                description={L('切换 RFC 7523 Client Assertion（PEM 私钥 / Exec 命令插件）或设置 Lark 国际版 / 私有部署域名。', 'Configure RFC 7523 Client Assertion (PEM / Exec) or custom Lark Global / private domains.')}
                open={authDomainOpen}
                onOpenChange={setAuthDomainOpen}
                customizedCount={authDomainCustomizedCount}
                summaryChips={[
                  authForm.authMode === 'client_assertion' ? 'Client Assertion (JWT)' : 'App Secret',
                  authForm.domain.trim() ? authForm.domain.trim() : L('默认官方域名', 'Default Domain')
                ]}
              >
                <div className="space-y-3.5">
                  <div className="overflow-hidden rounded-xl border border-zinc-200 bg-white" data-settings-field="lark-auth-mode">
                    <SettingRow
                      title={L("鉴权方式", "Authentication Mode")}
                      description={authForm.authMode === 'client_assertion'
                        ? L("无密钥 RFC 7523（private_key_jwt）：通过短期签名断言换取令牌，无需静态 App Secret。", "Keyless RFC 7523 (private_key_jwt): exchanges short-lived signed assertions without a static App Secret.")
                        : L("使用飞书应用静态 App Secret 鉴权（默认，兼容全部自建应用）。", "Authenticate with a static Lark App Secret (default).")}
                    >
                      <RowSegmented
                        ariaLabel={L("鉴权方式", "Authentication Mode")}
                        value={authForm.authMode}
                        onChange={value => {
                          const nextMode: LarkAuthMode = value === 'client_assertion' ? 'client_assertion' : 'app_secret';
                          updateAuthForm({
                            authMode: nextMode,
                            ...(nextMode === 'app_secret' ? { clearAppSecret: false } : {})
                          });
                        }}
                        options={[
                          { value: 'app_secret', label: 'App Secret' },
                          { value: 'client_assertion', label: 'Client Assertion' }
                        ]}
                      />
                    </SettingRow>

                    {authForm.authMode === 'client_assertion' && (
                      <div className="space-y-3 border-t border-zinc-100 px-4 py-3.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-[12px] font-medium text-zinc-700">{L("断言提供方式", "Assertion Provider")}</span>
                          <RowSegmented
                            ariaLabel={L("断言提供方式", "Assertion Provider")}
                            value={authForm.assertionProviderType}
                            onChange={value => updateAuthForm({ assertionProviderType: (value === 'exec' ? 'exec' : 'private_key') as LarkAssertionProviderType })}
                            options={[
                              { value: 'private_key', label: L("本地私钥 (PEM)", "Private Key (PEM)") },
                              { value: 'exec', label: L("命令插件 (Exec)", "Exec Command") }
                            ]}
                          />
                        </div>
                        {authForm.assertionProviderType === 'private_key' ? (
                          <div className="space-y-3">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="text-[12px] font-medium text-zinc-600">{L("私钥来源", "Private Key Source")}</span>
                              <RowSegmented
                                ariaLabel={L("私钥来源", "Private Key Source")}
                                value={authForm.privateKeySource}
                                onChange={value => updateAuthForm({ privateKeySource: value === 'pem' ? 'pem' : 'path' })}
                                options={[
                                  { value: 'path', label: L("PEM 文件路径（推荐）", "PEM File Path (Recommended)") },
                                  { value: 'pem', label: L("内联 PEM 私钥", "Inline PEM") }
                                ]}
                              />
                            </div>
                            {authForm.privateKeySource === 'path' ? (
                              <label className="block">
                                <span className="text-[12px] font-medium text-zinc-700">{L("PEM 私钥文件路径", "PEM Private Key Path")}</span>
                                <Input
                                  size="large"
                                  value={authForm.privateKeyPath}
                                  onChange={event => updateAuthForm({ privateKeyPath: event.target.value })}
                                  placeholder="/path/to/lark-private-key.pem"
                                  autoComplete="off"
                                  className="mt-1.5 font-mono text-[16px] sm:text-[12px]"
                                />
                                <p className="mt-1 text-[12px] leading-4 text-zinc-400">{L("绝对路径（位于 AgentDock 宿主机）；不落库，建议权限设为 chmod 600，轮换文件即自动生效。", "Absolute path on the AgentDock host; never stored in SQLite. Recommend chmod 600.")}</p>
                              </label>
                            ) : (
                              <label className="block">
                                <span className="flex items-center text-[12px] font-medium text-zinc-700">
                                  {L("内联 PEM 私钥", "Inline PEM Private Key")}
                                  {hasSavedPrivateKeyPem(current) && <span className="ml-2 font-normal text-zinc-400">{L("留空不修改", "Leave blank to keep unchanged")}</span>}
                                </span>
                                <Input.TextArea
                                  rows={4}
                                  value={authForm.privateKeyPem}
                                  onChange={event => updateAuthForm({ privateKeyPem: event.target.value })}
                                  placeholder={hasSavedPrivateKeyPem(current) ? L("已保存（绝不下发前端；粘贴新 PEM 可覆盖）", "Saved (never returned to frontend; paste a new PEM to replace)") : "-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"}
                                  className="mt-1.5 font-mono text-[16px] sm:text-[12px]"
                                />
                              </label>
                            )}
                            <div className="grid gap-3 sm:grid-cols-3">
                              <label className="block">
                                <span className="text-[12px] font-medium text-zinc-700">Key ID (kid) <span className="font-normal text-zinc-400">{L("可选", "Optional")}</span></span>
                                <Input
                                  size="middle"
                                  value={authForm.keyId}
                                  onChange={event => updateAuthForm({ keyId: event.target.value })}
                                  placeholder="kid_xxx"
                                  className="mt-1.5 font-mono text-[16px] sm:text-[12px]"
                                />
                              </label>
                              <label className="block">
                                <span className="text-[12px] font-medium text-zinc-700">{L("签名算法", "Algorithm")}</span>
                                <div className="mt-1.5">
                                  <CompactSelect
                                    size="sm"
                                    value={authForm.algorithm}
                                    placeholder={L("自动推断", "Auto-detect")}
                                    disabledText=""
                                    options={[
                                      { value: '', label: L("自动推断 (RS256/ES256)", "Auto (RS256/ES256)") },
                                      { value: 'RS256', label: 'RS256 (RSA)' },
                                      { value: 'ES256', label: 'ES256 (EC P-256)' }
                                    ]}
                                    onChange={value => updateAuthForm({ algorithm: (value === 'RS256' || value === 'ES256' ? value : '') as '' | LarkJwtAlgorithm })}
                                  />
                                </div>
                              </label>
                              <label className="block">
                                <span className="text-[12px] font-medium text-zinc-700">{L("断言有效期", "Assertion TTL")}</span>
                                <InputNumber<number>
                                  size="middle"
                                  min={30}
                                  max={300}
                                  step={10}
                                  precision={0}
                                  value={authForm.ttlSeconds}
                                  onChange={value => updateAuthForm({ ttlSeconds: value ?? 120 })}
                                  suffix="s"
                                  className="mt-1.5 !w-full font-mono"
                                />
                              </label>
                            </div>
                          </div>
                        ) : (
                          <div className="space-y-3">
                            <label className="block">
                              <span className="text-[12px] font-medium text-zinc-700">{L("可执行命令", "Executable Command")}</span>
                              <Input
                                size="large"
                                value={authForm.execCommand}
                                onChange={event => updateAuthForm({ execCommand: event.target.value })}
                                placeholder="/usr/local/bin/lark-assertion-helper"
                                autoComplete="off"
                                className="mt-1.5 font-mono text-[16px] sm:text-[12px]"
                              />
                              <p className="mt-1 text-[12px] leading-4 text-zinc-400">{L("通过 execFile（无 shell）直接执行，环境变量传入 LARK_ASSERTION_AUD 与 LARK_APP_ID；stdout 返回 JSON {\"value\":\"<jwt>\",\"targetInfo\"?:...} 或裸 JWT。", "Executed via execFile (no shell) with LARK_ASSERTION_AUD and LARK_APP_ID env vars; stdout must return JSON {\"value\":\"<jwt>\",\"targetInfo\"?:...} or a raw JWT.")}</p>
                            </label>
                            <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_140px]">
                              <label className="block">
                                <span className="text-[12px] font-medium text-zinc-700">{L("固定参数列表（每行一个）", "Fixed Arguments (one per line)")} <span className="font-normal text-zinc-400">{L("可选", "Optional")}</span></span>
                                <Input.TextArea
                                  rows={2}
                                  value={authForm.execArgsText}
                                  onChange={event => updateAuthForm({ execArgsText: event.target.value })}
                                  placeholder={L("--format\njson", "--format\njson")}
                                  className="mt-1.5 font-mono text-[16px] sm:text-[12px]"
                                />
                              </label>
                              <label className="block">
                                <span className="text-[12px] font-medium text-zinc-700">{L("执行超时", "Timeout")}</span>
                                <InputNumber<number>
                                  size="middle"
                                  min={500}
                                  max={60000}
                                  step={500}
                                  precision={0}
                                  value={authForm.execTimeoutMs}
                                  onChange={value => updateAuthForm({ execTimeoutMs: value ?? 10_000 })}
                                  suffix="ms"
                                  className="mt-1.5 !w-full font-mono"
                                />
                              </label>
                            </div>
                          </div>
                        )}
                        {hasSavedAppSecret(current) && (
                          <div className="rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2.5">
                            <div className="flex items-center justify-between gap-3">
                              <div className="min-w-0">
                                <div className="text-[12px] font-medium text-amber-900">{L("保存时清除已存储的旧 App Secret", "Purge stored legacy App Secret on save")}</div>
                                <div className="mt-0.5 text-[11px] leading-4 text-amber-800/90">{L("当前机器人库中仍保留旧静态 App Secret；确认无密钥校验通过后可开启此项彻底清理。", "A legacy static App Secret is still stored. Enable after verifying keyless auth to remove it.")}</div>
                              </div>
                              <Switch className="shrink-0" size="small" checked={authForm.clearAppSecret} onChange={checked => updateAuthForm({ clearAppSecret: checked })}/>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2" data-settings-field="lark-custom-domain">
                    <label className="block">
                      <span className="text-[12px] font-medium text-zinc-700">{L("OpenAPI 域名", "OpenAPI Domain")} <span className="font-normal text-zinc-400">{L("可选", "Optional")}</span></span>
                      <Input
                        size="middle"
                        value={authForm.domain}
                        onChange={event => updateAuthForm({ domain: event.target.value })}
                        placeholder="https://open.feishu.cn"
                        autoComplete="off"
                        className="mt-1.5 font-mono text-[16px] sm:text-[12px]"
                      />
                    </label>
                    <label className="block">
                      <span className="text-[12px] font-medium text-zinc-700">{L("OAuth 域名", "OAuth Base URL")} <span className="font-normal text-zinc-400">{L("可选", "Optional")}</span></span>
                      <Input
                        size="middle"
                        value={authForm.oauthBaseUrl}
                        onChange={event => updateAuthForm({ oauthBaseUrl: event.target.value })}
                        placeholder="https://accounts.feishu.cn"
                        autoComplete="off"
                        className="mt-1.5 font-mono text-[16px] sm:text-[12px]"
                      />
                    </label>
                  </div>
                </div>
              </SettingsDisclosureSection>
            </div>
          ) : (
            <div className="space-y-3.5">
              {/* Step 2 核心卡 #1：AI 执行环境与会话路由（Agent / 模型 / 推理强度 / 默认工作区 / 会话路由 / 群归属） */}
              <SettingsCard padding="none" fieldId="lark-ai-execution" className="overflow-hidden">
                <div className="flex items-center justify-between gap-2 border-b border-zinc-100 bg-zinc-50/55 px-3.5 py-2.5 sm:px-4">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <Bot size={13.5} className="shrink-0 text-zinc-500"/>
                    <span className="text-[12.5px] font-semibold text-zinc-800">{L('AI 执行环境与会话路由', 'AI Execution & Session Routing')}</span>
                  </div>
                  {workspace.trim() && (
                    <SettingsStatusPill tone="neutral" size="xs">
                      {compactWorkspaceHint(workspace)}
                    </SettingsStatusPill>
                  )}
                </div>
                <div data-settings-field="lark-default-agent" data-validation-field="lark-default-agent">
                  <SettingRow title={<>{L("默认 Agent", "Default Agent")}<RequiredMark /></>} description={defaultAgentLocked ? L("硬门禁已开启，保存关闭后解锁。", "Locked while Hard Gate is active; disable Hard Gate and save to change.") : L("飞书会话默认使用的 Agent。", "Default Agent for Lark sessions.")}>
                    <div className="w-full min-[520px]:w-64">
                      <AgentSelect size="sm" popupWidth={360} agents={agents} value={defaultAgentId} disabled={defaultAgentLocked} onChange={value => { setDefaultAgentId(value); setDefaultModel(''); setDefaultReasoningEffort(''); setHardGateEnabled(false); setHookTrustConfirmed(false); }}/>
                      {submitAttempted && !defaultAgentId && <InlineFieldError message={L("请先选择默认执行 Agent", "Select a default execution Agent")} testId="lark-default-agent-error"/>}
                    </div>
                  </SettingRow>
                </div>

                <div data-settings-field="lark-default-model">
                  <SettingRow title={L("默认模型", "Default Model")} description={!agentOptions.isFetching && !agentOptions.data?.models.length ? L("暂未取得可选模型，可从下拉切换「自定义模型 ID…」手填或尝试重新读取。", "Could not fetch model list; choose \"Custom model ID…\" to enter one manually or try refreshing.") : L("由 Agent 提供；默认已直接预选当前生效模型，也可切换或手填自定义模型。", "Provided by Agent; pre-selects the active default model, or choose/enter another.")}>
                    <div className="w-full min-[520px]:w-64"><ModelSelect key={defaultAgentId} size="sm" popupWidth={380} showMeta locale={locale} models={agentOptions.data?.models ?? []} defaultModel={agentOptions.data?.defaultModel} value={defaultModel} placeholder={L("选择默认模型", "Select default model")} testIdPrefix="lark-config-default-model" onChange={value => { setDefaultModel(value); setDefaultReasoningEffort(''); }}/></div>
                  </SettingRow>
                  <SettingRow title={L("推理强度", "Reasoning Effort")} description={!agentOptions.isFetching && !agentOptions.data?.reasoningEfforts.length ? L("该 Agent / 模型暂未提供可选强度，保留当前配置。", "No reasoning options reported; keeping current value.") : L("由 Agent / 模型提供；默认已直接预选当前生效档位。", "Provided by Agent / model; pre-selects the active default level.")}>
                    <div className="w-full min-[520px]:w-64"><CompactSelect size="sm" popupWidth={300} options={reasoningSelectState.options} value={reasoningSelectState.displayValue} placeholder={L("选择推理强度", "Select reasoning effort")} disabled={!reasoningSelectState.options.length} disabledText={L("当前 Agent 未提供推理强度", "No reasoning options available")} onChange={setDefaultReasoningEffort}/></div>
                  </SettingRow>
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-100 px-3.5 py-2 text-[12px] text-zinc-400 sm:px-4">
                    <span>{agentOptions.isFetching || refreshAgentOptions.isPending ? L("正在读取 Agent 配置…", "Loading Agent capabilities…") : L("模型与推理强度由 Agent 提供", "Models and reasoning options come from the Agent")}</span>
                    <button type="button" disabled={!defaultAgentId || agentOptions.isFetching || refreshAgentOptions.isPending} onClick={() => refreshAgentOptions.mutate({ agentId: defaultAgentId, model: defaultModel || undefined })} className="ui-press flex h-10 shrink-0 items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 text-[12.5px] font-medium text-zinc-600 hover:bg-zinc-100 disabled:opacity-40 sm:h-7 sm:rounded sm:border-transparent sm:bg-transparent sm:px-1.5 sm:text-[12px] sm:font-normal sm:text-zinc-500"><RefreshCw size={12}/>{L("重新读取", "Refresh")}</button>
                  </div>
                  {(agentOptions.data?.warning || agentOptions.isError || refreshAgentOptions.isError) && <p role="status" className="mx-4 mb-3 border-l-2 border-amber-300 bg-amber-50 px-2 py-1.5 text-[12px] leading-5 text-amber-800">{agentOptions.data?.warning ?? L("Agent 配置请求失败，请检查服务连接后重新读取。", "Failed to load Agent config; check server connection and refresh.")}</p>}
                </div>

                <div className="border-t border-zinc-100 px-3.5 py-3 sm:px-4" data-settings-field="lark-workspace" data-validation-field="lark-workspace">
                  <span className="text-[12px] font-medium text-zinc-700">{L("默认工作区（工作目录）", "Default Workspace")} <span className="font-normal text-zinc-400">{L("可选 · 配置硬门禁 Hook 时必填", "Optional · required for Hard Gate Hook")}</span></span>
                  <div className="flex items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <SuggestedValueInput value={workspace} onChange={setWorkspace} label={L("默认工作区", "Default Workspace")} placeholder={defaultWorkspace ? L(`留空则使用 ${defaultWorkspace}`, `Blank uses ${defaultWorkspace}`) : L("输入宿主机绝对路径", "Enter host absolute path")} suggestion={defaultWorkspace} suggestionLabel={L("填入当前 Agent 工作目录", "Fill Agent workspace")}/>
                    </div>
                    <button type="button" disabled={!capabilities.data?.directoryPicker || pickWorkspace.isPending} onClick={() => pickWorkspace.mutate()} className="mt-1.5 flex h-11 shrink-0 items-center gap-1.5 rounded-xl border border-zinc-300 bg-white px-3 text-[12.5px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-40 sm:h-10 sm:rounded-lg sm:text-[12px]"><FolderOpen size={14} className="sm:h-[13px] sm:w-[13px]"/>{capabilities.data?.directoryPicker ? L("选择", "Browse") : L("仅支持 Mac", "macOS only")}</button>
                  </div>
                  <p className="mt-1 text-[12px] leading-4 text-zinc-400">{L("指定该机器人新建飞书会话时 Agent 执行的宿主机目录；留空时使用所选 Agent 的工作目录，安装下方本地硬门禁 Hook 需先填写明确路径。", "Host directory where the selected Agent executes new Lark sessions; uses the Agent workspace when empty, and is required before installing the local Hard Gate Hook below.")}</p>
                </div>

                <div className="border-t border-zinc-100" data-settings-field="lark-session-route">
                  <SettingRow
                    title={L("会话路由", "Session Route")}
                    description={sessionRoute === 'main'
                      ? L("白名单成员（或未配白名单时的飞书应用创建者）@ 机器人或私聊时直接汇入当前主会话；其他成员自动回退独立会话。保留主会话自身的 SuperAgent 编排状态。", "Allowlisted users (or the Lark app owner when no allowlist is set) route directly into the Main Session; other members automatically fall back to isolated sessions. Preserves Main Session SuperAgent mode.")
                      : L("默认在飞书独立会话中处理对话，按下方粒度复用或隔离上下文。", "Default: handles conversations in isolated Lark sessions with configurable reuse scope below.")}
                  >
                    <RowSegmented
                      ariaLabel={L("会话路由", "Session Route")}
                      value={sessionRoute}
                      onChange={v => setSessionRoute(v === 'main' ? 'main' : 'isolated')}
                      options={[
                        { value: 'isolated', label: L("独立会话", "Isolated") },
                        { value: 'main', label: L("发送给主会话", "Main Session") }
                      ]}
                    />
                  </SettingRow>

                  {sessionRoute === 'main' && (
                    <>
                      <SettingRow
                        title={L("无主会话时回退", "Fallback When Main Session Unavailable")}
                        description={mainRouteFallback === 'reject'
                          ? L("当前未认领或主会话已停止时直接提示并拒绝，绝不私自新建独立会话。", "Reject with a clear message if no active Main Session exists.")
                          : L("当前未认领或主会话已停止时，自动回退到独立会话继续处理（推荐）。", "Automatically fall back to an isolated session when no active Main Session exists (recommended).")}
                      >
                        <RowSegmented
                          ariaLabel={L("无主会话时回退", "Fallback When Main Session Unavailable")}
                          value={mainRouteFallback}
                          onChange={v => setMainRouteFallback(v === 'reject' ? 'reject' : 'isolated')}
                          options={[
                            { value: 'isolated', label: L("回退独立会话", "Fallback Isolated") },
                            { value: 'reject', label: L("提示并拒绝", "Prompt & Reject") }
                          ]}
                        />
                      </SettingRow>
                      {!hasMainSession && (
                        <div data-testid="lark-main-route-missing-banner" className="mx-3.5 mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200/90 bg-amber-50/70 px-3 py-2 text-[11.5px] text-amber-900 sm:mx-4">
                          <span className="min-w-0 flex-1 leading-5">
                            {mainRouteFallback === 'reject'
                              ? L("当前尚未认领主会话，飞书消息将会被拒绝。建议先一键认领主会话。", "No Main Session is adopted yet — Lark messages will be rejected until you adopt one.")
                              : L("当前尚未认领主会话，消息会暂自动回退到独立会话；认领主会话后自动生效。", "No Main Session is adopted yet — messages will fall back to isolated sessions until adopted.")}
                          </span>
                          {(onAdopt || inSettingsCenter) && (
                            <button
                              type="button"
                              data-testid="lark-adopt-main-btn"
                              onClick={triggerAdoptMain}
                              className="inline-flex min-h-[44px] shrink-0 items-center gap-1 rounded-lg border border-amber-300 bg-white px-3 text-[12px] font-medium text-amber-900 hover:bg-amber-50 sm:min-h-0 sm:h-7 sm:px-2.5 sm:text-[11.5px]"
                            >
                              <span>{L("立即认领主会话", "Adopt Main Session")}</span>
                              <ChevronRight size={12}/>
                            </button>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>

                {sessionRoute === 'isolated' && (
                  <div className="border-t border-zinc-100" data-settings-field="group-session-scope">
                    <SettingRow
                      title={L("群聊会话归属", "Group Session Scope")}
                      description={groupSessionScope === 'chat'
                        ? L("普通群主流消息全群共享同一上下文（默认）；话题内消息按话题隔离。", "Main chat shares one context across the group (default); threads stay isolated.")
                        : groupSessionScope === 'per_turn'
                          ? L("每次唤醒都独立新建一次性会话，适合无状态工具或纯一次性任务。", "Starts a fresh one-shot session for every turn — ideal for stateless tasks.")
                          : L("普通群主流消息按发送人各自隔离上下文；话题内消息按话题隔离。", "Main chat isolates context per sender; threads stay isolated.")}
                    >
                      <RowSegmented
                        ariaLabel={L("群聊会话归属", "Group Session Scope")}
                        value={groupSessionScope}
                        onChange={v => setGroupSessionScope(normalizeLarkGroupSessionScope(v))}
                        options={[
                          { value: 'chat', label: L("全群共享", "Shared Group") },
                          { value: 'user', label: L("按人隔离", "Per Sender") },
                          { value: 'per_turn', label: L("每次新开", "Per Turn") }
                        ]}
                      />
                    </SettingRow>
                  </div>
                )}

                <div className="border-t border-zinc-100" data-settings-field="group-main-reply-mode" data-testid="lark-group-main-reply-mode">
                  <SettingRow
                    title={L("群主对话流 @ 触发回复方式", "Group Main-Stream @Mention Reply")}
                    description={groupMainReplyMode === 'thread'
                      ? L("在普通群主对话流直接 @ 机器人时，自动以话题形式回复并按话题延续上下文；已有话题、私聊、托管群、正则/值守及单轮 reply-mode 指令保持各自原优先级。", "Auto-creates a thread when @mentioned in a normal group's main stream and keeps follow-up context in that thread. Existing threads, DMs, handover groups, regex/watch rules, and per-turn reply-mode overrides keep their own precedence.")
                      : L("默认行为：普通群主对话流 @ 机器人直接在主对话流引用回复（上下文按上方群聊会话归属管理）；已有话题内消息仍在原话题回复。", "Default: replies directly in the main stream when @mentioned (context follows Group Session Scope above); messages inside existing threads stay in-thread.")}
                  >
                    <RowSegmented
                      ariaLabel={L("群主对话流 @ 触发回复方式", "Group Main-Stream @Mention Reply")}
                      value={groupMainReplyMode}
                      onChange={v => setGroupMainReplyMode(normalizeLarkGroupMainReplyMode(v))}
                      options={[
                        { value: 'direct', label: L("直接回复主流", "Direct Reply") },
                        { value: 'thread', label: L("自动新建话题", "Auto-New Thread") }
                      ]}
                    />
                  </SettingRow>
                </div>
              </SettingsCard>

              {/* Step 2 核心卡 #2：安全与访问控制（成员白名单 / 互聊机器人白名单 / 高危安全门禁） */}
              <SettingsCard padding="none" fieldId="lark-safety-section" className="overflow-hidden">
                <div className="flex items-center justify-between gap-2 border-b border-zinc-100 bg-zinc-50/55 px-3.5 py-2.5 sm:px-4">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <Shield size={13.5} className="shrink-0 text-zinc-500"/>
                    <span className="text-[12.5px] font-semibold text-zinc-800">{L('安全与访问控制', 'Safety & Access Control')}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <SettingsStatusPill tone={restrictUsers ? 'info' : 'neutral'} size="xs">
                      {restrictUsers ? L(`仅 ${allowedUserNames.length} 位成员`, `${allowedUserNames.length} member(s)`) : L('所有人可用', 'Everyone')}
                    </SettingsStatusPill>
                    {gateEnabled && (
                      <SettingsStatusPill tone={hardGateEnabled ? 'accent' : 'info'} size="xs">
                        {hardGateEnabled ? L('软+硬门禁', 'Soft + Hard') : L('软门禁', 'Soft Gate')}
                      </SettingsStatusPill>
                    )}
                  </div>
                </div>

                <div data-settings-field="lark-allowed-users">
                  <SettingRow title={L("可使用机器人的成员", "Allowed Users")} description={L("默认所有人可用；限制后仅名单内成员可与机器人对话。", "Everyone by default; restrict access to specific members.")}>
                    <RowSegmented ariaLabel={L("可使用机器人的成员", "Allowed Users")} value={restrictUsers ? 'restricted' : 'all'} onChange={value => setRestrictUsers(value === 'restricted')} options={[{ value: 'all', label: L("所有人", "Everyone") }, { value: 'restricted', label: L("指定成员", "Specific Members") }]}/>
                  </SettingRow>
                  {restrictUsers && <div className="border-t border-zinc-100 px-4 pb-3.5 pt-3" data-validation-field="lark-allowed-users-input">
                    <LarkAllowlistEditor
                      fieldTestId="lark-allowed-users-editor"
                      label={L("成员姓名或成员 ID（ou_…）", "Member name or ID (ou_…)")}
                      required
                      target="user"
                      botAppId={current?.appId}
                      entries={allowedUserNames}
                      boundByEntry={allowedUserBindings}
                      onChange={(nextEntries, nextBindings) => {
                        setAllowedUserNames(nextEntries);
                        setAllowedUserBindings(nextBindings);
                      }}
                      placeholder={L("输入飞书显示姓名或 ou_ 开头 ID，回车添加", "Enter Lark name or ou_ ID, press Enter")}
                      helperText={L("按姓名匹配需与机器人至少同在一个群；遇重名或纯私聊，可直接填 ou_ 开头成员 ID。", "Name matching requires sharing a group with the bot; use an ou_ ID for duplicate names or DM-only.")}
                      requiredError={submitAttempted && !allowedUserNames.length ? L("已限制指定成员，请至少添加 1 位成员姓名或成员 ID", "Add at least 1 allowed member name or ou_ ID") : undefined}
                      banner={Boolean(current?.allowedEmails.length && !current.allowedUsers.length)
                        ? <div className="mb-2 border-l-2 border-amber-400 bg-amber-50 px-2.5 py-2 text-[12px] leading-5 text-amber-800">{L("检测到旧邮箱白名单，请改填飞书显示姓名或 ou_ 开头成员 ID 后保存。", "Legacy email allowlist detected. Replace with Lark display names or ou_ IDs before saving.")}</div>
                        : undefined}
                    />
                  </div>}
                </div>

                <div className="border-t border-zinc-100" data-settings-field="lark-peer-bots">
                  <SettingRow title={L("可调用机器人的其他机器人", "Allowed Peer Bots")} description={L("控制同群其他机器人能否通过 @ 触发当前机器人。", "Control whether peer bots in the same group can trigger this bot.")}>
                    <RowSegmented ariaLabel={L("可调用机器人的其他机器人", "Allowed Peer Bots")} value={peerBotsAllowed ? 'all' : 'restricted'} onChange={value => setPeerBotsAllowed(value === 'all')} options={[{ value: 'all', label: L("所有机器人", "All Bots") }, { value: 'restricted', label: L("指定机器人", "Specific Bots") }]}/>
                  </SettingRow>
                  {!peerBotsAllowed && <div className="border-t border-zinc-100 px-4 pb-3.5 pt-3" data-validation-field="lark-allowed-bots-input">
                    <LarkAllowlistEditor
                      fieldTestId="lark-allowed-bots-editor"
                      label={L("机器人名称或 ID（ou_…）", "Bot name or ID (ou_…)")}
                      required
                      target="bot"
                      botAppId={current?.appId}
                      entries={allowedBotNames}
                      boundByEntry={allowedBotBindings}
                      onChange={(nextEntries, nextBindings) => {
                        setAllowedBotNames(nextEntries);
                        setAllowedBotBindings(nextBindings);
                      }}
                      placeholder={L("输入机器人名称或 ou_ 开头 ID，回车添加", "Enter bot name or ou_ ID, press Enter")}
                      helperText={L("按名称匹配需与目标机器人在同一群内，也可直接填写其 ou_ 开头 ID。", "Name matching requires sharing a group with the bot, or enter its ou_ ID directly.")}
                      requiredError={submitAttempted && !allowedBotNames.length ? L("已限制指定互聊机器人，请至少添加 1 个机器人名称或 ID", "Add at least 1 allowed peer bot name or ou_ ID") : undefined}
                    />
                  </div>}
                </div>

                <div className="border-t border-zinc-100" data-settings-field="lark-gate-config">
                  <SettingRow
                    inline
                    title={L("高危操作安全门禁", "High-Risk Safety Gate")}
                    description={gateEnabled
                      ? L("已开启：不在高危白名单的成员受软门禁约束；可在下方高级区配置正则与 Hook 硬门禁。", "Enabled: non-allowlisted users get soft-gate rules; expand below for regex & Hook Hard Gate.")
                      : L("默认关闭：普通权限执行；开启后强制启用安全提示词软门禁并可配置硬门禁。", "Off by default; enable to enforce safety guardrails and optional Hook Hard Gate.")}
                  >
                    <Switch
                      className="shrink-0"
                      size="small"
                      aria-label={L("高危操作安全门禁", "High-Risk Safety Gate")}
                      checked={gateEnabled}
                      onChange={() => {
                        const next = !gateEnabled;
                        setGateEnabled(next);
                        if (next) setGateAdvOpen(true);
                        if (!next) setHardGateEnabled(false);
                      }}
                    />
                  </SettingRow>
                </div>
              </SettingsCard>

              {/* Step 2 折叠高级区 #1：自动建项目与群项目绑定 */}
              <SettingsDisclosureSection
                groupId="lark-workspace-projects-advanced"
                icon={FolderOpen}
                title={L('自动建项目与群项目绑定', 'Project Root & Chat Bindings')}
                description={L('配置 /project new 受控根目录、项目绑定管理员 open_id 以及查看/解绑当前群项目映射。', 'Configure /project new root directory, project binding owner open_id, and manage bound Lark chats.')}
                open={projectBindingsOpen}
                onOpenChange={setProjectBindingsOpen}
                customizedCount={projectBindingsCustomizedCount}
                summaryChips={[
                  projectRootDir.trim() ? compactWorkspaceHint(projectRootDir) : '~/workspace',
                  (botProjectBindings.data?.bindings?.length ?? 0) > 0
                    ? L(`${botProjectBindings.data!.bindings.length} 个已绑定群`, `${botProjectBindings.data!.bindings.length} bound chat(s)`)
                    : L('无群绑定', 'No bindings')
                ]}
              >
                <div className="space-y-3.5">
                  <div data-settings-field="lark-project-root-dir">
                    <span className="text-[12px] font-medium text-zinc-700">{L("自动新建项目根目录", "Auto-Create Project Root Dir")} <span className="font-normal text-zinc-400">{L("可选（/project new 或绑定不存在项目时生效）", "Optional (used by /project new)")}</span></span>
                    <div className="flex items-start gap-2">
                      <div className="min-w-0 flex-1">
                        <SuggestedValueInput value={projectRootDir} onChange={setProjectRootDir} label={L("自动新建项目根目录", "Project Root Dir")} placeholder={L("留空默认 ~/workspace（或默认工作区的上级目录）", "Defaults to ~/workspace or parent of workspace")} suggestion={workspace.trim() || defaultWorkspace} suggestionLabel={L("使用当前工作区目录", "Use current workspace")}/>
                      </div>
                      <button type="button" disabled={!capabilities.data?.directoryPicker || pickProjectRootDir.isPending} onClick={() => pickProjectRootDir.mutate()} className="mt-1.5 flex h-11 shrink-0 items-center gap-1.5 rounded-xl border border-zinc-300 bg-white px-3 text-[12.5px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-40 sm:h-10 sm:rounded-lg sm:text-[12px]"><FolderOpen size={14} className="sm:h-[13px] sm:w-[13px]"/>{capabilities.data?.directoryPicker ? L("选择", "Browse") : L("仅支持 Mac", "macOS only")}</button>
                    </div>
                    <p className="mt-1 text-[12px] leading-4 text-zinc-400">{L("在飞书群/私聊发送 /project bind <项目名>（不存在时自动建）或 /project new <项目名> 时，目录将严格创建在此根目录下。", "Projects created via /project new or /project bind are strictly contained under this root directory.")}</p>
                  </div>

                  <div data-settings-field="lark-project-owner-open-id">
                    <span className="text-[12px] font-medium text-zinc-700">{L("项目绑定管理员 open_id", "Project Binding Owner open_id")} <span className="font-normal text-zinc-400">{L("可选（留空自动识别飞书应用创建者）", "Optional (auto-detects app owner if blank)")}</span></span>
                    <Input
                      size="large"
                      value={projectOwnerOpenId}
                      onChange={event => setProjectOwnerOpenId(event.target.value)}
                      placeholder={L("留空自动获取应用创建者；如需指定请填 ou_xxxx", "Auto-detect app owner, or enter ou_xxxx")}
                      className="mt-1.5 font-mono text-[16px] sm:text-[12px]"
                    />
                    <p className="mt-1 text-[12px] leading-4 text-zinc-400">{L("仅本人（应用创建者或此处指定的 open_id）可执行 /project bind、/project new、/project unbind 及卡片绑定/解绑按钮；查看与刷新总结按白名单放行。", "Only the app owner (or specified open_id) can bind, switch, create, or unbind projects; summary view/refresh follows the allowlist.")}</p>
                  </div>

                  {current?.appId && (botProjectBindings.data?.bindings?.length ?? 0) > 0 && (
                    <div className="rounded-xl border border-zinc-200 bg-zinc-50/60 p-3">
                      <div className="mb-2 text-[11.5px] font-medium text-zinc-700">
                        {L(`当前已绑定的飞书群 / 私聊（${botProjectBindings.data!.bindings.length}）`, `Bound Lark Chats (${botProjectBindings.data!.bindings.length})`)}
                      </div>
                      <div className="space-y-1.5">
                        {botProjectBindings.data!.bindings.map(binding => (
                          <div key={`${binding.appId}:${binding.chatId}`} className="flex items-center justify-between gap-2 rounded-lg border border-zinc-200/80 bg-white px-2.5 py-1.5 text-[11.5px]">
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5 truncate font-medium text-zinc-800">
                                <span className="truncate">
                                  {binding.chatName || (binding.chatType === 'p2p' ? L('私聊会话', 'Direct Message') : L('未命名群聊', 'Unnamed Group'))}
                                </span>
                                <span className="shrink-0 text-zinc-400">→</span>
                                <span className="truncate">{binding.projectName}</span>
                              </div>
                              <div className="mt-0.5 truncate font-mono text-[10.5px] text-zinc-400">
                                {binding.chatId} · {binding.cwd}
                              </div>
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5">
                              {(() => {
                                const botMasterEnabled = turnSync.enabled;
                                const effectiveOn = botMasterEnabled && (binding.syncWebTurns ?? turnSync.sources.web);
                                return (
                                  <button
                                    type="button"
                                    disabled={toggleBotProjectSyncWeb.isPending || !botMasterEnabled}
                                    title={
                                      botMasterEnabled
                                        ? L('点击切换：是否把网页端发起的问答同步到这个飞书群/私聊', 'Toggle syncing Web-initiated turns to this Lark chat')
                                        : L('第 1 步「飞书消息呈现、卡片与同步 → 同步非飞书触发轮次」总开关已关闭，请先前往开启', 'Master turn-sync switch in Step 1 (Messages, Cards & Sync) is off; enable it first')
                                    }
                                    onClick={() => toggleBotProjectSyncWeb.mutate({
                                      appId: binding.appId,
                                      chatId: binding.chatId,
                                      syncWebTurns: !effectiveOn
                                    })}
                                    className={`rounded border px-2 py-0.5 text-[11px] disabled:cursor-not-allowed disabled:opacity-45 ${
                                      effectiveOn
                                        ? 'border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                                        : 'border-zinc-200 bg-white text-zinc-500 hover:bg-zinc-100'
                                    }`}
                                  >
                                    {!botMasterEnabled
                                      ? L("网页同步：关（总开关已关）", "Web Sync: Off (Master Off)")
                                      : effectiveOn
                                        ? L("网页同步：开", "Web Sync: On")
                                        : L("网页同步：关", "Web Sync: Off")}
                                  </button>
                                );
                              })()}
                              <button
                                type="button"
                                disabled={unbindBotProject.isPending}
                                onClick={() => unbindBotProject.mutate({ appId: binding.appId, chatId: binding.chatId })}
                                className="shrink-0 rounded border border-zinc-200 px-2 py-0.5 text-[11px] text-zinc-600 hover:border-red-200 hover:bg-red-50 hover:text-red-700"
                              >
                                {L("解绑", "Unlink")}
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </SettingsDisclosureSection>

              {/* Step 2 折叠高级区 #2：SuperAgent 编排模式与输出可见性 */}
              <SettingsDisclosureSection
                groupId="lark-superagent-advanced"
                fieldId="lark-superagent-settings"
                icon={Zap}
                title={L('SuperAgent 编排模式与输出可见性', 'SuperAgent Orchestration & Output Visibility')}
                description={L('配置该机器人会话是否默认启用 SuperAgent 拆活编排，以及编排者 agent_text 回复与派生子会话过程如何回推到飞书（群内也可随时发送 /superagent on|off|once 临时切换）。', 'Configure default SuperAgent task delegation for this bot, how orchestrator agent_text replies push back asynchronously, and whether derived side-session progress is sent to Lark (/superagent on|off|once also works in chat).')}
                open={superagentOpen}
                onOpenChange={setSuperagentOpen}
                customizedCount={superagentCustomizedCount}
                summaryChips={[
                  superagent.defaultMode === 'on'
                    ? L('默认常开', 'Always On')
                    : superagent.defaultMode === 'once'
                      ? L('首轮单次', 'Once')
                      : L('默认关闭', 'Off'),
                  superagent.subtaskVisibility === 'verbose'
                    ? L('子会话过程', 'Verbose')
                    : superagent.subtaskVisibility === 'milestones'
                      ? L('关键节点', 'Milestones')
                      : L('仅编排汇总', 'Silent')
                ]}
              >
                <div data-testid="lark-superagent-settings" className="overflow-hidden rounded-xl border border-zinc-200 bg-white">
                  <SettingRow
                    title={L("默认编排模式", "Default Orchestrator Mode")}
                    description={superagent.defaultMode === 'on'
                      ? L("新会话自动开启 SuperAgent 模式：自动拆活派子会话，子任务完成后异步督办并整理结论回推。", "New sessions start in SuperAgent mode: delegate side tasks and asynchronously push summarized conclusions.")
                      : superagent.defaultMode === 'once'
                        ? L("仅首轮启用编排，发完自动切回普通直执模式。", "Arms orchestration for the first turn only, then reverts to direct execution.")
                        : L("默认关闭（普通直执模式）；群内仍可用 /superagent on 或在网页端按需临时开启。", "Off by default (direct execution); still toggleable via /superagent on or the Web UI.")}
                  >
                    <div data-testid="lark-superagent-default-mode" className="w-full min-[520px]:w-auto">
                      <RowSegmented
                        ariaLabel={L("默认编排模式", "Default Orchestrator Mode")}
                        value={superagent.defaultMode}
                        onChange={value => setSuperagent(prev => ({ ...prev, defaultMode: value === 'on' || value === 'once' ? value : 'off' }))}
                        options={[
                          { value: 'off', label: L("关闭", "Off") },
                          { value: 'on', label: L("常开", "Always On") },
                          { value: 'once', label: L("单轮", "Once") }
                        ]}
                      />
                    </div>
                  </SettingRow>
                  <SettingRow
                    title={L("编排者输出形式", "Orchestrator Delivery Format")}
                    description={superagent.deliveryFormat === 'agent_text'
                      ? L("将编排者每轮回复以纯文本 agent_text 推送到飞书（含派活说明与督办整理结论），避免冗余卡片。", "Sends orchestrator replies as clean agent_text messages (dispatch acks & async conclusions) without card chrome.")
                      : superagent.deliveryFormat === 'card'
                        ? L("强制以飞书卡片展示编排者进度与结论。", "Always render orchestrator updates and conclusions as Lark cards.")
                        : quietReply
                          ? L("沿用第 1 步回复风格：当前为「静默文本」，直接发送纯文本结论。", "Matches Step 1 reply style: currently Quiet Text.")
                          : L("沿用第 1 步回复风格：当前为「Trace 卡片」，以卡片展示进度与结论。", "Matches Step 1 reply style: currently Trace Cards.")}
                  >
                    <div data-testid="lark-superagent-delivery-format" className="w-full min-[520px]:w-auto">
                      <RowSegmented
                        ariaLabel={L("编排者输出形式", "Orchestrator Delivery Format")}
                        value={superagent.deliveryFormat}
                        onChange={value => setSuperagent(prev => ({ ...prev, deliveryFormat: value === 'agent_text' || value === 'card' ? value : 'inherit' }))}
                        options={[
                          {
                            value: 'inherit',
                            label: quietReply
                              ? L("沿用（静默文本）", "Match (Quiet)")
                              : L("沿用（Trace 卡）", "Match (Card)")
                          },
                          { value: 'agent_text', label: L("纯文本", "agent_text") },
                          { value: 'card', label: L("卡片", "Card") }
                        ]}
                      />
                    </div>
                  </SettingRow>
                  <SettingRow
                    title={L("编排者回复同步", "Orchestrator Reply Sync")}
                    description={superagent.orchestratorReplyMode === 'final_only'
                      ? L("跳过中间派活确认，待本批派生子任务全部收敛验收后，仅回推编排者整理出的最终结论。", "Skips intermediate dispatch acks and pushes only the final summarized conclusion once all tasks settle.")
                      : L("同步编排者全部 agent_text 回复（包括接单派活确认、阶段汇总与最终验收结论）。", "Sends all orchestrator agent_text replies (dispatch acks, progress summaries, and final conclusions).")}
                  >
                    <div data-testid="lark-superagent-reply-mode" className="w-full min-[520px]:w-auto">
                      <RowSegmented
                        ariaLabel={L("编排者回复同步", "Orchestrator Reply Sync")}
                        value={superagent.orchestratorReplyMode}
                        onChange={value => setSuperagent(prev => ({ ...prev, orchestratorReplyMode: value === 'final_only' ? 'final_only' : 'all' }))}
                        options={[
                          { value: 'all', label: L("全部编排回复", "All Replies") },
                          { value: 'final_only', label: L("仅最终结论", "Final Only") }
                        ]}
                      />
                    </div>
                  </SettingRow>
                  <SettingRow
                    title={L("派生子会话过程可见性", "Derived Side-Session Visibility")}
                    description={superagent.subtaskVisibility === 'verbose'
                      ? L("同步派生子会话的执行过程与产出（建议配合下方话题折叠，避免污染群主消息流）。", "Forwards derived side-session turns to Lark (pair with thread collapse to keep main chat clean).")
                      : superagent.subtaskVisibility === 'milestones'
                        ? L("仅在子任务启动、需要拍板或交付待验收时发送轻量节点提示，不刷过程日志。", "Sends lightweight milestone notices on subtask start, needs-input, and review-ready events.")
                        : L("静默不发送子会话过程，群内仅看编排者统一整理后的回复，最清爽不刷屏。", "Silent: hides side-session chatter so chat only sees the orchestrator's clean summaries.")}
                  >
                    <div data-testid="lark-superagent-subtask-visibility" className="w-full min-[520px]:w-auto">
                      <RowSegmented
                        ariaLabel={L("派生子会话过程可见性", "Derived Side-Session Visibility")}
                        value={superagent.subtaskVisibility}
                        onChange={value => setSuperagent(prev => ({ ...prev, subtaskVisibility: value === 'milestones' || value === 'verbose' ? value : 'silent' }))}
                        options={[
                          { value: 'silent', label: L("仅编排汇总", "Silent") },
                          { value: 'milestones', label: L("关键节点", "Milestones") },
                          { value: 'verbose', label: L("子会话过程", "Verbose") }
                        ]}
                      />
                    </div>
                  </SettingRow>
                  <SettingRow
                    inline
                    title={L("群聊话题内折叠过程", "Collapse Progress in Group Threads")}
                    description={L("默认关闭：开启后在群聊里将派生子任务的节点与过程折叠到触发消息的话题串下；主会话督办结论与交互卡片始终保持原消息作用域。", "Off by default: collapses derived subtask milestones and progress under the trigger message thread in group chats; main-session supervision conclusions and interactive cards stay in the original message scope.")}
                  >
                    <Switch
                      className="shrink-0"
                      size="small"
                      aria-label={L("群聊话题内折叠过程", "Collapse Progress in Group Threads")}
                      checked={superagent.threadCollapse}
                      onChange={() => setSuperagent(prev => ({ ...prev, threadCollapse: !prev.threadCollapse }))}
                    />
                  </SettingRow>
                  {superagent.defaultMode !== 'off' && (!turnSync.enabled || !turnSync.sources.supervision) && (
                    <div className="mx-3.5 mb-3 mt-1 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] leading-5 text-amber-800 sm:mx-4">
                      <span className="flex min-w-0 flex-1 items-start gap-2">
                        <AlertTriangle size={14} className="mt-0.5 shrink-0 text-amber-600"/>
                        <span>{L("提示：当前关闭了第 1 步「飞书消息呈现、卡片与同步 → 系统督办」，子任务完成后的异步验收结论将不会自动回推到飞书，建议保持开启。", "Tip: Step 1 \"Lark Messages, Cards & Sync → Supervision\" is off; async conclusions after side tasks complete will not auto-push back to Lark unless enabled.")}</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setStep(1);
                          setDisplayOpen(true);
                          scrollToSettingsField('lark-turn-sync');
                        }}
                        className="inline-flex shrink-0 items-center gap-0.5 font-semibold text-accent underline-offset-2 hover:underline"
                      >
                        <span>{L("前往第 1 步开启", "Open Turn Sync (Step 1)")}</span>
                        <ChevronRight size={12}/>
                      </button>
                    </div>
                  )}
                </div>
              </SettingsDisclosureSection>

              {/* Step 2 折叠高级区 #3：群协作工具与前置提示词 */}
              <SettingsDisclosureSection
                groupId="lark-agent-advanced"
                icon={MessageSquareText}
                title={L('群协作工具与前置提示词（高级）', 'Group Collaboration Tools & Pre-injected Prompt')}
                description={L('控制 Agent 读取群聊/发消息/@ 交接权限，并设置每轮对话隐式前置的 Markdown 提示词。', 'Control group read/send/@handover tools and prepend an implicit Markdown prompt on every Lark turn.')}
                open={agentAdvOpen}
                onOpenChange={setAgentAdvOpen}
                customizedCount={agentAdvCustomizedCount}
                summaryChips={[
                  groupToolsEnabled ? (groupToolsAllowSend ? L('群工具读写', 'Group R/W') : L('群工具只读', 'Group Read-only')) : L('群工具关闭', 'Group Tools Off'),
                  preInjectPrompt.trim() ? L('已配前置提示词', 'Pre-prompt set') : L('无前置提示词', 'No pre-prompt')
                ]}
              >
                <div className="space-y-3.5">
                  <div className="overflow-hidden rounded-xl border border-zinc-200 bg-white" data-settings-field="lark-group-tools">
                    <SettingRow inline title={L("启用 Agent 群协作工具", "Enable Group Collaboration Tools")} description={L("允许 Agent 在当前飞书群发现其他已配置 Agent，并读取增量消息。", "Allows the Agent to discover peer bots and read incremental group messages.")}>
                      <Switch className="shrink-0" size="small" checked={groupToolsEnabled} onChange={() => { const next = !groupToolsEnabled; setGroupToolsEnabled(next); if (!next) setGroupToolsAllowSend(false); }}/>
                    </SettingRow>
                    {groupToolsEnabled && <SettingRow inline title={L("允许 Agent 发消息与 @交接", "Allow Sending Messages & @Handovers")} description={L("关闭后仅保留 self、peers、messages 和 wait 只读能力。", "When off, restricts tools to read-only self, peers, messages, and wait.")}>
                      <Switch className="shrink-0" size="small" checked={groupToolsAllowSend} onChange={() => setGroupToolsAllowSend(value => !value)}/>
                    </SettingRow>}
                    <div className="border-t border-zinc-100 bg-zinc-50/70 px-4 py-3 text-[12px] leading-5 text-zinc-600" data-testid="lark-group-tools-benefits">
                      <p className="font-medium text-zinc-700">{L('开启群协作工具的好处', 'Why enable Group Collaboration Tools')}</p>
                      <ul className="mt-1.5 list-disc space-y-1 pl-4 text-zinc-500">
                        <li><span className="font-medium text-zinc-600">{L('读群上下文：', 'Read group context: ')}</span>{L('直接读取群内增量消息与话题上下文，不用手动转发、贴截图或复制长文；', 'read incremental group messages and topic context directly without manual forwarding, screenshots, or copy-pasting;')}</li>
                        <li><span className="font-medium text-zinc-600">{L('多 Agent 协作：', 'Multi-Agent collaboration: ')}</span>{L('发现同群内已托管的其他 Agent，按专长 @ 交接、并行处理；', 'discover other managed Agents in the same chat and hand off tasks via @mentions in parallel;')}</li>
                        <li><span className="font-medium text-zinc-600">{L('减少搬运：', 'Less context switching: ')}</span>{L('任务在群里自然流转，上下文和结论留在群内，不用在多个会话间来回倒；', 'keep tasks, context, and conclusions flowing inside the chat instead of bouncing across sessions;')}</li>
                        <li><span className="font-medium text-zinc-600">{L('权限不变：', 'Permissions unchanged: ')}</span>{L('群协作只开放「读群 / 发现 peer / 协作发送」能力，谁能触发任务仍由机器人白名单与高危确认控制。', 'group tools only grant read/discover/collaborative-send capabilities; who can trigger tasks is still controlled by bot allowlists and high-risk confirmations.')}</li>
                      </ul>
                    </div>
                    <div className="flex items-start gap-1.5 border-t border-zinc-100 px-4 py-3 text-[12px] leading-5 text-zinc-500"><Info size={14} className="mt-0.5 shrink-0"/><span>{L("缺少群成员、消息或发消息权限时，Agent 会停止对应操作并给出管理员授权链接；不会索要 App Secret。", "If permissions are missing, the Agent halts and displays an admin auth link without asking for App Secret.")}</span></div>
                  </div>

                  <div data-settings-field="lark-pre-inject-prompt">
                    <span className="text-[12px] font-medium text-zinc-700">{L("预注入 Prompt", "Pre-injected Prompt")} <span className="font-normal text-zinc-400">{L("可选，Markdown", "Optional, Markdown")}</span></span>
                    <InlineErrorBoundary scope="prompt-editor" resetKey={selectedAppId ?? ''}>
                      <Suspense fallback={<div className="mt-1.5 rounded-md border border-zinc-200 bg-zinc-50 p-3 text-[12px] text-zinc-400">{L("正在加载编辑器…", "Loading editor…")}</div>}>
                        <PromptEditor value={preInjectPrompt} onChange={setPreInjectPrompt} aiContext={promptAiContext} resetKey={selectedAppId ?? ''}/>
                      </Suspense>
                    </InlineErrorBoundary>
                    <p className="mt-1 text-[12px] leading-5 text-zinc-400">{L("每轮飞书对话都会在用户请求前隐式注入，不会在 Agent 聊天记录中重复显示为用户消息。", "Implicitly prepended to every Lark turn without duplicating in user chat history.")}</p>
                  </div>
                </div>
              </SettingsDisclosureSection>

              {/* Step 2 折叠高级区 #2：精细门禁与高风险正则 */}
              <SettingsDisclosureSection
                groupId="lark-gate-advanced"
                icon={Shield}
                title={L('精细门禁、高危白名单与 Hook 配置', 'Fine-Grained Gates, High-Risk Regex & Hooks')}
                description={L('管理高危操作豁免名单、拦截正则表达式与原生工具调用 Hook 硬门禁。', 'Configure high-risk allowlist, command regex patterns, and native Hook Hard Gate.')}
                open={gateAdvOpen}
                onOpenChange={setGateAdvOpen}
                customizedCount={gateAdvCustomizedCount}
                summaryChips={[
                  gateEnabled ? (hardGateEnabled ? L('硬门禁已开启', 'Hard Gate On') : L('软门禁已开启', 'Soft Gate On')) : L('门禁未启用', 'Gate Off'),
                  highRiskPattern.trim() ? L('已配高危正则', 'Regex configured') : L('默认高危规则', 'Default regex')
                ]}
              >
                {!gateEnabled ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-zinc-200 bg-zinc-50/60 px-3.5 py-3 text-[12px] text-zinc-600">
                    <span>{L('当前未开启高危操作安全门禁；开启后可自定义高危豁免白名单、拦截正则与本地 Hook 硬门禁。', 'High-Risk Safety Gate is currently off. Enable it to configure allowlists, regex rules, and Hard Gate Hooks.')}</span>
                    <button
                      type="button"
                      onClick={() => setGateEnabled(true)}
                      className="ui-press inline-flex h-9 items-center rounded-lg border border-zinc-300 bg-white px-3 text-[12px] font-medium text-zinc-800 hover:bg-zinc-50 sm:h-7"
                    >
                      {L('立即开启门禁', 'Enable Gate')}
                    </button>
                  </div>
                ) : (
                  <div className="space-y-3" data-settings-field="lark-high-risk-pattern">
                    <div data-validation-field="lark-high-risk-users">
                      <LarkAllowlistEditor
                        fieldTestId="lark-high-risk-users-editor"
                        label={L("允许执行高危操作的成员", "High-Risk Allowed Users")}
                        optionalHint={L("留空则沿用上方成员白名单", "Leave empty to inherit regular allowlist")}
                        target="user"
                        botAppId={current?.appId}
                        entries={highRiskAllowedUserNames}
                        boundByEntry={highRiskAllowedUserBindings}
                        onChange={(nextEntries, nextBindings) => {
                          setHighRiskAllowedUserNames(nextEntries);
                          setHighRiskAllowedUserBindings(nextBindings);
                        }}
                        placeholder={L("输入飞书显示姓名或 ou_ 开头 ID，回车添加", "Enter Lark name or ou_ ID, press Enter")}
                        helperText={L("支持飞书显示姓名或 ou_ 开头成员 ID；按姓名匹配需与机器人同群，重名或纯私聊请填 ou_ ID。", "Enter Lark display names or ou_ IDs. Name matching requires a shared group; use ou_ IDs for duplicates or DM-only.")}
                        banner={legacyHighRiskNeedsMigration
                          ? <div className="mb-2 border-l-2 border-amber-400 bg-amber-50 px-2.5 py-2 text-[12px] leading-5 text-amber-800">{L("检测到旧高危邮箱名单，请改填姓名或 ou_ 开头成员 ID 后再保存，避免意外放宽权限。", "Legacy email list detected. Replace with names or ou_ IDs before saving.")}</div>
                          : undefined}
                      />
                    </div>

                    <div className="block">
                      <AiFieldHeader
                        label={L("高危操作正则表达式", "High-Risk Regex Pattern")}
                        htmlFor="lark-high-risk-pattern"
                        assist={
                          <AiTextAssistControl
                            mode="regex_generate"
                            variant="pill"
                            size="xs"
                            popoverSide="top"
                            popoverAlign="end"
                            value={highRiskPattern}
                            onChange={setHighRiskPattern}
                            onFlash={highRiskFlash.triggerFlash}
                            resetKey={selectedAppId ?? ''}
                            context={() => ({
                              field: L("飞书机器人高危操作拦截正则", "High-risk command regex for Lark bot"),
                              purpose: L("匹配需要拦截或二次确认的高危命令/操作（例如 rm -rf、git push --force、DROP TABLE、生产发布等）", "Matches destructive commands to block or guard (e.g., rm -rf, git push --force, DROP TABLE)"),
                              botContext: promptAiContext
                            })}
                            testId="lark-high-risk-regex-ai"
                          />
                        }
                      />
                      <div className={`mt-1.5 rounded-lg ${highRiskFlash.flashClass}`}>
                        <Input.TextArea id="lark-high-risk-pattern" value={highRiskPattern} onChange={event => setHighRiskPattern(event.target.value)} autoSize={{ minRows: 4, maxRows: 10 }} status={highRiskPatternValidation.valid ? undefined : 'error'} className="font-mono text-[16px] leading-5 sm:text-[12px]"/>
                      </div>
                      {!highRiskPatternValidation.valid && <p className="mt-1.5 flex items-start gap-1 text-[12px] leading-5 text-red-600"><AlertTriangle size={12} className="mt-0.5 shrink-0"/>{highRiskPatternValidation.error}</p>}
                    </div>

                    <div className="overflow-hidden rounded-xl border border-zinc-200 bg-white">
                      <SettingRow inline title={L("软门禁", "Soft Gate")} description={L("门禁启用后固定开启，隐式注入禁止绕过的安全 Prompt。", "Always active when gating is enabled; injects strict safety rules.")}>
                        <Switch className="shrink-0" size="small" checked disabled/>
                      </SettingRow>
                      <SettingRow inline className={!hookStatus.data?.installed && !hardGateEnabled ? 'opacity-60' : ''} title={L("硬门禁", "Hard Gate")} description={hookStatus.data?.installed ? L("Hook 已配置，可以开启硬门禁。", "Hook configured — Hard Gate is ready to enable.") : agentSelectionSaved ? hookStatus.data?.reason ?? L("请先检测并配置 Hook。", "Detect and configure Hook first.") : L("点击下方按钮会先保存当前默认 Agent，再检测并配置 Hook。", "Saves the default Agent first, then detects and installs the Hook.")}>
                        <Switch className="shrink-0" size="small" checked={hardGateEnabled} disabled={!hardGateCanToggle} onChange={() => setHardGateEnabled(value => !value)}/>
                      </SettingRow>
                    </div>

                    {hardGateHookMissing && <div className="rounded-md border border-amber-200 bg-amber-50 px-2.5 py-2 text-[12px] leading-5 text-amber-800">{L("已保存的硬门禁 Hook 当前未检测到。其他设置仍可保存；如需恢复硬门禁，请先关闭上方开关，再重新检测并配置 Hook。", "Saved Hard Gate hook was not detected. Toggle off above and re-run detection to restore it.")}</div>}

                    <HoverTooltip content={hookDisabledReason}>
                      <span className="block w-full">
                        <button
                          type="button"
                          data-testid="lark-install-hook-btn"
                          disabled={Boolean(hookDisabledReason) || installHook.isPending}
                          onClick={() => installHook.mutate()}
                          className="ui-press flex h-11 w-full items-center justify-center gap-2 rounded-xl border border-zinc-300 bg-white text-[13px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-40 sm:h-9 sm:rounded-md sm:text-[12px]"
                        >
                          <Wrench size={14} className="sm:h-[13px] sm:w-[13px]"/>
                          <span>
                            {installHook.isPending
                              ? L("正在检测并配置 Hook", "Detecting & configuring Hook")
                              : hookStatus.data?.installed
                                ? L("重新检测并配置 Hook", "Re-detect & Configure Hook")
                                : L("检测并配置 Hook", "Detect & Configure Hook")}
                          </span>
                        </button>
                      </span>
                    </HoverTooltip>

                    {hookDisabledReason && (
                      <div data-testid="lark-hook-disabled-hint" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200/80 bg-amber-50/60 px-3 py-2 text-[11.5px] leading-4 text-amber-800">
                        <span className="flex min-w-0 flex-1 items-start gap-1.5">
                          <Info size={12} className="mt-0.5 shrink-0 text-amber-600"/>
                          <span>{hookDisabledReason}</span>
                        </span>
                        {!workspace.trim() && (
                          <button
                            type="button"
                            data-testid="lark-hook-goto-workspace-btn"
                            onClick={() => focusInvalidField({ fieldId: 'lark-workspace' })}
                            className="inline-flex shrink-0 items-center gap-0.5 font-semibold text-accent underline-offset-2 hover:underline"
                          >
                            <span>{L("去填写工作区", "Set workspace")}</span>
                            <ChevronRight size={12}/>
                          </button>
                        )}
                      </div>
                    )}

                    {hookStatus.data?.supported === false && <div className="rounded-md border border-amber-200 bg-amber-50 px-2.5 py-2 text-[12px] leading-5 text-amber-800">{hookStatus.data.reason}</div>}
                    {hookStatus.data?.trustInstructions && <div className="rounded-md border border-zinc-200 bg-white px-3 py-2 text-[12px] leading-5 text-zinc-500">{hookStatus.data.trustInstructions}</div>}
                  </div>
                )}
              </SettingsDisclosureSection>
            </div>
          )}
        </>}
        </DeferredMount>
        {savedBanner && <div role="status" className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-[12px] font-medium text-emerald-800"><CheckCircle2 size={14} className="shrink-0 text-emerald-600"/><span>{savedBanner}</span></div>}
        {formError && <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-3 py-2.5 text-[12px] leading-5 text-red-700"><div>{formError.message}</div>{permissionRelatedError && permissionSettingsUrl && <a href={permissionSettingsUrl} target="_blank" rel="noreferrer" className="mt-2 inline-flex items-center gap-1 font-medium text-red-800 underline decoration-red-300 underline-offset-2 hover:text-red-950">{L("打开当前机器人的权限配置", "Open bot permission settings")}<ExternalLink size={11}/></a>}</div>}
        </div>
      </div>

      {/* 底部统一操作栏：显式展示保存禁用原因与跨 Step 一键跳转 */}
      <div data-testid="lark-config-footer" className="shrink-0 border-t border-zinc-100 bg-white px-4 py-2.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6 sm:py-3">
        <div className={embedded ? 'mx-auto max-w-3xl' : ''}>
        {saveBlocker && (
          <div
            role="alert"
            data-testid="lark-save-disabled-reason"
            className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200/90 bg-amber-50/75 px-3 py-1.5 text-[11.5px] leading-4 text-amber-900"
          >
            <span className="flex min-w-0 flex-1 items-center gap-1.5">
              <AlertTriangle size={12} className="shrink-0 text-amber-600"/>
              <span className="break-words">{saveBlocker.reason}</span>
            </span>
            {saveBlocker.actionLabel && saveBlocker.onAction && (
              <button
                type="button"
                data-testid="lark-save-blocker-jump-btn"
                onClick={saveBlocker.onAction}
                className="inline-flex shrink-0 items-center gap-0.5 font-semibold text-accent underline-offset-2 hover:underline"
              >
                <span>{saveBlocker.actionLabel}</span>
                <ChevronRight size={12}/>
              </button>
            )}
          </div>
        )}
        <div className="flex items-center gap-2">
          {current ? <button type="button" onClick={() => { remove.reset(); setConfirmation('delete'); }} className="ui-press flex h-11 shrink-0 items-center justify-center gap-1.5 rounded-xl border border-red-200/70 bg-red-50/40 px-3 text-[13px] font-medium text-red-600 hover:bg-red-50 sm:h-auto sm:rounded-md sm:border-transparent sm:bg-transparent sm:px-2 sm:py-1.5 sm:text-[12px]"><Trash2 size={14} className="sm:h-[13px] sm:w-[13px]"/><span className="sm:hidden">{L("删除", "Delete")}</span><span className="hidden sm:inline">{L("删除配置", "Delete Bot")}</span></button> : <span className="hidden text-[12px] text-zinc-400 sm:inline">{L("App ID 将作为唯一主键，不能重复配置", "App ID must be unique and cannot be duplicated")}</span>}
          <div className="ml-auto flex min-w-0 flex-1 items-center justify-end gap-2 sm:flex-none sm:gap-1.5">
            {dirty && (
              <button
                type="button"
                disabled={save.isPending}
                onClick={handleDiscard}
                className="ui-press h-11 shrink-0 rounded-xl border border-zinc-200 px-3 text-[13px] font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-45 sm:h-auto sm:rounded-md sm:px-2.5 sm:py-1.5 sm:text-xs"
              >
                {L("放弃改动", "Discard")}
              </button>
            )}
            {step === 2 && <button type="button" onClick={() => setStep(1)} className="ui-press h-11 shrink-0 rounded-xl border border-zinc-200 px-3.5 text-[13.5px] font-medium text-zinc-700 hover:bg-zinc-100 sm:h-auto sm:rounded-md sm:border-transparent sm:px-3 sm:py-1.5 sm:text-xs sm:text-zinc-600">{L("上一步", "Back")}</button>}
            {!embedded && <button type="button" onClick={requestClose} className="ui-press h-11 shrink-0 rounded-xl border border-zinc-200 px-3.5 text-[13.5px] font-medium text-zinc-700 hover:bg-zinc-100 sm:h-auto sm:rounded-md sm:border-transparent sm:px-3 sm:py-1.5 sm:text-xs sm:text-zinc-600">{step === 2 && current && !current.setupComplete ? L("稍后完成", "Finish Later") : L("取消", "Cancel")}</button>}
            <button type="submit" disabled={save.isPending || agentCapabilitiesPending} data-testid="lark-save-submit-btn" className="ui-press h-11 min-w-[96px] flex-1 rounded-xl bg-zinc-900 px-4 text-[14px] font-medium text-white hover:bg-zinc-700 active:scale-[.98] disabled:cursor-not-allowed disabled:opacity-35 sm:h-auto sm:min-w-20 sm:flex-none sm:rounded-md sm:px-3 sm:py-1.5 sm:text-xs">{save.isPending ? L("保存中", "Saving") : agentCapabilitiesPending ? L("读取模型中", "Loading models") : advancesToAgentStep ? L("下一步", "Next") : L("保存", "Save")}</button>
          </div>
        </div>
        </div>
      </div>
      </form>
      )}
    </div>
  );

  return <>
    <ExitGate open={registrationOpen}>
      <LarkRegistrationDialog
        onClose={() => { setRegistrationOpen(false); void qc.invalidateQueries({ queryKey: ['lark-config'] }); }}
        onComplete={result => {
          qc.setQueryData(['lark-config'], result.config);
          hydratedSelection.current = null;
          setSelectedAppId(result.appId);
          setStep(1);
          setRegistrationOpen(false);
        }}
      />
    </ExitGate>
    {embedded ? formContent : (
      <div inert={registrationOpen} aria-hidden={registrationOpen || undefined} className="ui-overlay ui-overlay-sheet fixed inset-0 z-[60] grid place-items-center bg-scrim/25 p-0 sm:p-4" onMouseDown={event => { if (event.currentTarget === event.target) requestClose(); }}>
        {formContent}
      </div>
    )}
    <ConfirmDialog
      open={Boolean(confirmation)}
      tone={confirmation === 'delete' ? 'danger' : 'warning'}
      title={confirmation === 'delete' ? L("删除机器人配置？", "Delete bot configuration?") : confirmation === 'incomplete' ? L("稍后再完成配置？", "Finish setup later?") : L("放弃未保存的配置？", "Discard unsaved changes?")}
      description={confirmation === 'delete' ? L(`将删除“${current?.name ?? '当前机器人'}”的凭证、监听和门禁配置。已有会话记录不会删除。`, `Delete credentials, listener, and gate config for "${current?.name ?? 'this bot'}"? Existing session history is preserved.`) : confirmation === 'incomplete' ? L("Agent 配置尚未完成。若已开启监听，机器人仍会接收消息，并提示发送人补充运行配置。", "Agent setup is incomplete. If listening is enabled, incoming messages will prompt for configuration.") : L("当前填写的机器人信息尚未保存，关闭后需要重新填写。", "Unsaved bot settings will be lost if you close now.")}
      confirmLabel={confirmation === 'delete' ? L("确认删除", "Delete") : confirmation === 'incomplete' ? L("稍后完成", "Finish Later") : L("放弃修改", "Discard")}
      busy={confirmation === 'delete' && remove.isPending}
      error={confirmation === 'delete' && remove.error ? remove.error.message : undefined}
      onCancel={() => { if (!remove.isPending) setConfirmation(undefined); }}
      onConfirm={() => { if (confirmation === 'delete') remove.mutate(); else { setConfirmation(undefined); onClose(); } }}
    />
  </>;
}

export function LarkConfigModal(props: Omit<LarkConfigPanelProps, 'embedded'>) {
  return <LarkConfigPanel {...props} embedded={false}/>;
}
