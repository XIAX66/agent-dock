import { KeyboardEvent, lazy, Suspense, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Bot, Check, CheckCircle2, ChevronDown, ChevronRight, ExternalLink, Eye, EyeOff, FolderOpen, Info, Plus, RefreshCw, Regex, Trash2, Wrench, X } from 'lucide-react';
import { Input, InputNumber, Switch } from 'antd';
import { defaultLarkTraceLimit, validateHighRiskPattern } from '@agent-dock/agent-dock-shared';
import { api, type Agent, type LarkAssertionProviderType, type LarkAuthMode, type LarkJwtAlgorithm, type LarkQueuedSteerMode, type LarkTurnSyncConfig } from './api';
import { BotAvatar } from './AgentIcon';
import { AiFieldHeader, AiTextAssistControl, useAiFlash } from './AiTextAssist';
import { CompactSelect } from './CompactSelect';
import { DeferredMount, DeferredSkeleton } from './DeferredMount';
import { ExitGate } from './ExitGate';
import { DEFAULT_LARK_AUTH_FORM, DEFAULT_LARK_TURN_SYNC, DEFAULT_NEW_LARK_BOT_FORM, buildLarkAuthPayload, canSaveHardGate, canToggleHardGate, hasSavedAppSecret, hasSavedPrivateKeyPem, hydrateLarkAuthForm, isLarkAuthFormReady, normalizeLarkTurnSyncForm, resolveReasoningEffort, withSavedOption, type LarkAuthFormState } from './lark-config-form';
import { LarkRegistrationDialog } from './LarkRegistrationDialog';
import { LarkTurnSyncControls, summarizeLarkTurnSync } from './LarkTurnSyncControls';
import { agentModelsQueryKey, loadAgentModels, readCachedAgentModels } from './model-cache';
import { SuggestedValueInput } from './SuggestedValueInput';
import { ConfirmDialog, IconButton, SettingRow, SlidingSegmented } from './ui-controls';
import { useSyncFormFromRemote } from './useSyncFormFromRemote';
import { WebBaseUrlInput } from './WebBaseUrlInput';
import { useBi } from './i18n';

const PromptEditor = lazy(() => import('./PromptEditor'));

const parseMemberNames = (value: string) => [...new Set(value.split(/[\n,，]/).map(item => item.trim()).filter(Boolean))];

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

function MemberNameTagInput({ value, placeholder, onChange }: { value: string[]; placeholder: string; onChange(value: string[]): void }) {
  const L = useBi();
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const commit = (raw = draft) => {
    const additions = parseMemberNames(raw);
    if (additions.length) onChange([...new Set([...value, ...additions])]);
    setDraft('');
  };
  const remove = (name: string) => onChange(value.filter(item => item !== name));
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' || event.key === ',' || event.key === '，') { event.preventDefault(); commit(); }
    else if (event.key === 'Backspace' && !draft && value.length) remove(value[value.length - 1]!);
  };
  return <div role="group" aria-label={L("成员真实姓名", "Member full name")} onClick={() => inputRef.current?.focus()} className="mt-2 flex min-h-12 cursor-text flex-wrap items-center gap-x-2 gap-y-2 rounded-xl border border-zinc-300 bg-zinc-50/70 p-2 ui-field-within focus-within:bg-white sm:min-h-11 sm:rounded-lg">
    {value.map(item => <span key={item} title={item} className="flex min-h-[36px] max-w-full items-center rounded-lg border border-zinc-200 bg-white pl-3 pr-1 text-[13px] font-medium text-zinc-700 shadow-[0_1px_1px_rgba(24,24,27,.04)] sm:min-h-0 sm:h-7 sm:rounded-md sm:pl-2.5 sm:text-[12px]">
      <span className="min-w-0 truncate">{item}</span>
      <button type="button" aria-label={L(`移除 ${item}`, `Remove ${item}`)} onPointerDown={event => event.preventDefault()} onClick={() => remove(item)} className="ml-1.5 grid h-8 w-8 shrink-0 place-items-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-300 sm:h-5 sm:w-5 sm:rounded"><X size={13} className="sm:h-[11px] sm:w-[11px]"/></button>
    </span>)}
    <input ref={inputRef} aria-label={L("输入成员真实姓名", "Enter member full name")} value={draft} onChange={event => setDraft(event.target.value)} onKeyDown={onKeyDown} onBlur={() => commit()} onPaste={event => { const text = event.clipboardData.getData('text'); if (/[\n,，]/.test(text)) { event.preventDefault(); commit(`${draft}\n${text}`); } }} placeholder={value.length ? L("继续添加成员…", "Add another member…") : placeholder} className="min-h-[38px] min-w-36 flex-[1_0_9rem] border-0 bg-transparent px-1 text-[16px] text-zinc-800 outline-none placeholder:text-zinc-400 sm:min-h-0 sm:h-7 sm:text-[12px]"/>
  </div>;
}

export interface LarkConfigPanelProps {
  agents: Agent[];
  onClose(): void;
  onOpenRegexTriggers?(): void;
  embedded?: boolean;
}

export function LarkConfigPanel({ agents, onClose, onOpenRegexTriggers, embedded = false }: LarkConfigPanelProps) {
  const L = useBi();
  const [registrationOpen, setRegistrationOpen] = useState(false);
  const qc = useQueryClient();
  const config = useQuery({ queryKey: ['lark-config'], queryFn: api.larkConfig });
  const capabilities = useQuery({ queryKey: ['system-capabilities'], queryFn: api.systemCapabilities });
  const [confirmation, setConfirmation] = useState<'incomplete' | 'discard' | 'delete'>();
  const [savedBanner, setSavedBanner] = useState<string>();
  const hydratedSelection = useRef<string | null>(null);
  const [selectedAppId, setSelectedAppId] = useState<string | null>(null);
  const [step, setStep] = useState<1 | 2>(1);
  const [name, setName] = useState('');
  const [workspace, setWorkspace] = useState('');
  const [webBaseUrl, setWebBaseUrl] = useState('');
  const [appId, setAppId] = useState('');
  const [authForm, setAuthForm] = useState<LarkAuthFormState>(DEFAULT_LARK_AUTH_FORM);
  const [advancedDomainOpen, setAdvancedDomainOpen] = useState(false);
  const updateAuthForm = (patch: Partial<LarkAuthFormState>) => setAuthForm(prev => ({ ...prev, ...patch }));
  const [restrictUsers, setRestrictUsers] = useState(false);
  const [allowedUserNames, setAllowedUserNames] = useState<string[]>([]);
  const [allowedBotNames, setAllowedBotNames] = useState<string[]>([]);
  const [peerBotsAllowed, setPeerBotsAllowed] = useState<boolean>(DEFAULT_NEW_LARK_BOT_FORM.peerBotsAllowed);
  const [defaultAgentId, setDefaultAgentId] = useState('');
  const [defaultModel, setDefaultModel] = useState('');
  const [defaultReasoningEffort, setDefaultReasoningEffort] = useState('');
  const [preInjectPrompt, setPreInjectPrompt] = useState('');
  const [groupToolsEnabled, setGroupToolsEnabled] = useState<boolean>(DEFAULT_NEW_LARK_BOT_FORM.groupToolsEnabled);
  const [groupToolsAllowSend, setGroupToolsAllowSend] = useState<boolean>(DEFAULT_NEW_LARK_BOT_FORM.groupToolsAllowSend);
  const [groupSessionScope, setGroupSessionScope] = useState<'user' | 'chat'>(DEFAULT_NEW_LARK_BOT_FORM.groupSessionScope);
  const [highRiskAllowedUserNames, setHighRiskAllowedUserNames] = useState<string[]>([]);
  const [highRiskPattern, setHighRiskPattern] = useState('');
  const [gateEnabled, setGateEnabled] = useState<boolean>(DEFAULT_NEW_LARK_BOT_FORM.gateEnabled);
  const [hardGateEnabled, setHardGateEnabled] = useState(false);
  const [hookTrustConfirmed, setHookTrustConfirmed] = useState(false);
  const [showSecret, setShowSecret] = useState(false);
  const [listening, setListening] = useState<boolean>(DEFAULT_NEW_LARK_BOT_FORM.listening);
  const [pushIntervalMs, setPushIntervalMs] = useState<number>(DEFAULT_NEW_LARK_BOT_FORM.pushIntervalMs);
  const [traceLimit, setTraceLimit] = useState(String(defaultLarkTraceLimit));
  const [quietReply, setQuietReply] = useState<boolean>(DEFAULT_NEW_LARK_BOT_FORM.quietReply);
  const [reactionResponseEnabled, setReactionResponseEnabled] = useState<boolean>(DEFAULT_NEW_LARK_BOT_FORM.reactionResponseEnabled);
  const [showQueuedCard, setShowQueuedCard] = useState<boolean>(DEFAULT_NEW_LARK_BOT_FORM.showQueuedCard);
  const [mentionOnProgressCard, setMentionOnProgressCard] = useState<boolean>(DEFAULT_NEW_LARK_BOT_FORM.mentionOnProgressCard);
  const [queuedSteerMode, setQueuedSteerMode] = useState<LarkQueuedSteerMode>(DEFAULT_NEW_LARK_BOT_FORM.queuedSteerMode);
  const [queuedSteerFallbackToInterrupt, setQueuedSteerFallbackToInterrupt] = useState<boolean>(DEFAULT_NEW_LARK_BOT_FORM.queuedSteerFallbackToInterrupt);
  const [turnSync, setTurnSync] = useState<LarkTurnSyncConfig>(DEFAULT_LARK_TURN_SYNC);

  const activeAppId = selectedAppId ?? config.data?.bots[0]?.appId ?? null;
  const activeAppIdRef = useRef(activeAppId);
  activeAppIdRef.current = activeAppId;
  const current = config.data?.bots.find(bot => bot.appId === activeAppId);
  const defaultWorkspace = agents.find(agent => agent.id === defaultAgentId)?.cwd || capabilities.data?.workingDirectory;
  const agentSelectionSaved = Boolean(current?.setupComplete && current.defaultAgentId === defaultAgentId);
  const defaultAgentLocked = Boolean(hardGateEnabled || current?.hardGateEnabled);
  const highRiskPatternValidation = useMemo(() => validateHighRiskPattern(highRiskPattern), [highRiskPattern]);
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
  const promptAiContext = [
    L(`机器人名称：${name.trim() || appId.trim() || '未命名'}`, `Bot: ${name.trim() || appId.trim() || 'Untitled'}`),
    L(`Agent：${agents.find(agent => agent.id === defaultAgentId)?.name ?? (defaultAgentId || '未选择')}`, `Agent: ${agents.find(agent => agent.id === defaultAgentId)?.name ?? (defaultAgentId || 'None')}`),
    L(`工作区：${workspace.trim() || '使用 Agent 默认工作目录'}`, `Workspace: ${workspace.trim() || 'Agent default'}`),
    L(`群协作工具：${groupToolsEnabled ? (groupToolsAllowSend ? '已开启（可读写）' : '已开启（只读）') : '未开启'}`, `Group tools: ${groupToolsEnabled ? (groupToolsAllowSend ? 'Read & Write' : 'Read-only') : 'Off'}`),
    L(`回复模式：${quietReply ? '静默回复（最终答案由服务端自动发送）' : 'Trace 卡片'}`, `Reply mode: ${quietReply ? 'Quiet Reply' : 'Trace Card'}`),
    L(`非飞书轮次同步：${summarizeLarkTurnSync(turnSync)}`, `Non-Lark turn sync: ${summarizeLarkTurnSync(turnSync)}`)
  ].join('\n');

  useSyncFormFromRemote(config.data, () => {
    if (selectedAppId !== null) return;
    const firstBot = config.data!.bots[0];
    setSelectedAppId(firstBot?.appId ?? '');
    setStep(firstBot && !firstBot.setupComplete ? 2 : 1);
  });

  useSyncFormFromRemote(config.data && selectedAppId !== null ? selectedAppId : null, () => {
    if (selectedAppId === null) return;
    if (hydratedSelection.current === selectedAppId) return;
    hydratedSelection.current = selectedAppId;
    setSavedBanner(undefined);
    syncProfile.reset();
    inspect.reset();
    const bot = config.data!.bots.find(item => item.appId === selectedAppId);
    const nextAuth = hydrateLarkAuthForm(bot);
    setName(bot?.name ?? ''); setWorkspace(bot?.workspace ?? ''); setWebBaseUrl(bot?.webBaseUrl ?? ''); setAppId(bot?.appId ?? ''); setAuthForm(nextAuth); setAdvancedDomainOpen(Boolean(nextAuth.domain || nextAuth.oauthBaseUrl)); setRestrictUsers(Boolean(bot?.allowedUsers.length || bot?.allowedEmails.length || bot?.allowedUserNames?.length)); setAllowedUserNames(bot?.allowedUserNames?.length ? bot.allowedUserNames : (bot?.allowedUsers ?? []).map(user => user.name)); setAllowedBotNames(bot?.allowedBotNames?.length ? bot.allowedBotNames : (bot?.allowedBots ?? []).map(b => b.name)); setPeerBotsAllowed(bot?.peerBotsAllowed !== false);
    setDefaultAgentId(agents.some(agent => agent.id === bot?.defaultAgentId) ? bot?.defaultAgentId ?? '' : agents[0]?.id ?? '');
    setDefaultModel(bot?.defaultModel ?? ''); setDefaultReasoningEffort(bot?.defaultReasoningEffort ?? ''); setListening(bot ? bot.listening : DEFAULT_NEW_LARK_BOT_FORM.listening); setPushIntervalMs(bot?.pushIntervalMs ?? DEFAULT_NEW_LARK_BOT_FORM.pushIntervalMs); setTraceLimit((bot?.traceLimit ?? defaultLarkTraceLimit).toString()); setQuietReply(bot ? bot.quietReply : DEFAULT_NEW_LARK_BOT_FORM.quietReply); setReactionResponseEnabled(bot ? bot.reactionResponseEnabled !== false : DEFAULT_NEW_LARK_BOT_FORM.reactionResponseEnabled); setShowQueuedCard(bot ? bot.showQueuedCard !== false : DEFAULT_NEW_LARK_BOT_FORM.showQueuedCard); setMentionOnProgressCard(bot ? bot.mentionOnProgressCard === true : DEFAULT_NEW_LARK_BOT_FORM.mentionOnProgressCard); setQueuedSteerMode(bot ? (bot.queuedSteerMode ?? 'interrupt') : DEFAULT_NEW_LARK_BOT_FORM.queuedSteerMode); setQueuedSteerFallbackToInterrupt(bot ? (bot.queuedSteerMode === 'mid-turn' && bot.queuedSteerFallbackToInterrupt === true) : DEFAULT_NEW_LARK_BOT_FORM.queuedSteerFallbackToInterrupt); setTurnSync(bot?.turnSync ? normalizeLarkTurnSyncForm(bot.turnSync) : DEFAULT_LARK_TURN_SYNC);
    setPreInjectPrompt(bot?.preInjectPrompt ?? ''); setGroupToolsEnabled(bot ? bot.groupToolsEnabled : DEFAULT_NEW_LARK_BOT_FORM.groupToolsEnabled); setGroupToolsAllowSend(bot ? bot.groupToolsAllowSend : DEFAULT_NEW_LARK_BOT_FORM.groupToolsAllowSend); setGroupSessionScope(bot ? bot.groupSessionScope : DEFAULT_NEW_LARK_BOT_FORM.groupSessionScope); setHighRiskAllowedUserNames(bot?.highRiskAllowedUserNames?.length ? bot.highRiskAllowedUserNames : (bot?.highRiskAllowedUsers ?? []).map(user => user.name)); setHighRiskPattern(bot?.highRiskPattern ?? ''); setGateEnabled(bot ? bot.gateEnabled : DEFAULT_NEW_LARK_BOT_FORM.gateEnabled); setHardGateEnabled(bot?.hardGateEnabled ?? false); setHookTrustConfirmed(bot?.hookTrustConfirmed ?? false);
  });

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
  const save = useMutation({
    mutationFn: async () => {
      const authPayload = buildLarkAuthPayload(authForm, appId, current);
      const larkSaved = await api.saveLarkConfig({
        stage: 'lark',
        ...authPayload,
        workspace: workspace.trim(),
        webBaseUrl: webBaseUrl.trim(),
        allowedUserNames: restrictUsers ? allowedUserNames : [],
        allowedEmails: [],
        allowedBotNames: peerBotsAllowed ? [] : allowedBotNames,
        peerBotsAllowed,
        listening,
        pushIntervalMs,
        traceLimit: Number(traceLimit),
        quietReply,
        reactionResponseEnabled,
        showQueuedCard,
        mentionOnProgressCard,
        queuedSteerMode,
        queuedSteerFallbackToInterrupt: queuedSteerMode === 'mid-turn' && queuedSteerFallbackToInterrupt,
        turnSync
      });
      qc.setQueryData(['lark-config'], larkSaved);
      return api.saveLarkConfig({ stage: 'agent', originalAppId: appId.trim(), defaultAgentId, defaultModel, defaultReasoningEffort: effectiveDefaultReasoningEffort, preInjectPrompt, groupToolsEnabled, groupToolsAllowSend, groupSessionScope, highRiskAllowedUserNames, highRiskAllowedEmails: [], highRiskPattern, gateEnabled, softGateEnabled: gateEnabled, hardGateEnabled, hookTrustConfirmed });
    },
    onSuccess: data => {
      qc.setQueryData(['lark-config'], data);
      const savedId = appId.trim();
      setSelectedAppId(savedId);
      updateAuthForm({ appSecret: '', privateKeyPem: '', clearAppSecret: false });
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
      const saved = await api.saveLarkConfig({ stage: 'agent', originalAppId: current!.appId, defaultAgentId, defaultModel, defaultReasoningEffort: effectiveDefaultReasoningEffort, preInjectPrompt, listening, groupToolsEnabled, groupToolsAllowSend, groupSessionScope, highRiskAllowedUserNames, highRiskAllowedEmails: [], highRiskPattern, gateEnabled: true, softGateEnabled: true, hardGateEnabled: false, hookTrustConfirmed: false });
      qc.setQueryData(['lark-config'], saved);
      return api.installLarkHook(current!.appId, highRiskPattern);
    },
    onSuccess: result => { qc.setQueryData(['lark-hook-status', current!.appId, defaultAgentId], result); setGateEnabled(true); setHardGateEnabled(false); setHookTrustConfirmed(true); void qc.invalidateQueries({ queryKey: ['lark-config'] }); }
  });
  const remove = useMutation({ mutationFn: () => api.deleteLarkConfig(current!.appId), onSuccess: data => { qc.setQueryData(['lark-config'], data); const firstBot = data.bots[0]; setSelectedAppId(firstBot?.appId ?? ''); setStep(firstBot && !firstBot.setupComplete ? 2 : 1); setConfirmation(undefined); } });
  const pickWorkspace = useMutation({ mutationFn: api.selectDirectory, onSuccess: result => setWorkspace(result.path) });
  const agentCapabilitiesPending = step === 2 && Boolean(defaultAgentId) && !agentOptions.data && (agentOptions.isLoading || agentOptions.isFetching);
  const agentCapabilitiesReady = step !== 2 || Boolean(agentOptions.data);
  const authReady = isLarkAuthFormReady(authForm, appId, current);
  const larkStageValid = Boolean(authReady && (!restrictUsers || allowedUserNames.length) && (peerBotsAllowed || allowedBotNames.length) && (quietReply || (Number.isInteger(pushIntervalMs) && pushIntervalMs >= 500 && pushIntervalMs <= 20000)));
  const agentStageValid = Boolean(defaultAgentId && agentCapabilitiesReady && (!gateEnabled || highRiskPatternValidation.valid) && !legacyHighRiskNeedsMigration && hardGateReadyToSave);
  const advancesToAgentStep = step === 1 && !current?.setupComplete;
  const canSave = advancesToAgentStep ? larkStageValid : larkStageValid && agentStageValid;
  const larkCredentialsReady = authReady;
  const formError = refreshAgentOptions.error ?? save.error ?? remove.error ?? pickWorkspace.error ?? inspect.error ?? syncProfile.error ?? installHook.error ?? (agentOptions.data ? undefined : agentOptions.error) ?? config.error;
  const permissionSettingsUrl = /^cli_[\w-]+$/.test(appId.trim()) ? `https://open.larkoffice.com/app/${encodeURIComponent(appId.trim())}/auth` : undefined;
  const permissionRelatedError = Boolean(formError && /权限|permission|通讯录|邮箱|open[_ ]?id|资源点|visible range/i.test(formError.message));
  const requestClose = () => {
    const incompleteDraft = Boolean(current && !current.setupComplete);
    const unsavedNewBot = !current && selectedAppId === '' && Boolean(
      appId.trim()
      || authForm.appSecret.trim()
      || authForm.privateKeyPath.trim()
      || authForm.privateKeyPem.trim()
      || authForm.execCommand.trim()
      || workspace.trim()
    );
    if (incompleteDraft || unsavedNewBot) { setConfirmation(incompleteDraft ? 'incomplete' : 'discard'); return; }
    onClose();
  };

  const formContent = (
    <form
      onSubmit={event => { event.preventDefault(); if (!canSave) return; setSavedBanner(undefined); if (advancesToAgentStep) setStep(2); else save.mutate(); }}
      className={embedded
        ? 'flex min-h-0 flex-1 flex-col overflow-hidden'
        : 'ui-dialog flex h-[100dvh] w-full max-w-none flex-col overflow-hidden rounded-none border-0 border-zinc-200 bg-white shadow-[0_20px_64px_rgba(24,24,27,.18)] sm:h-auto sm:max-h-[calc(100dvh-2rem)] sm:max-w-[640px] sm:rounded-[14px] sm:border'}
    >
      {embedded ? (
        <div className="flex shrink-0 flex-col gap-2 border-b border-zinc-100 px-3.5 py-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:px-5 sm:py-2.5">
          <p className="hidden min-w-0 text-[12px] text-zinc-500 sm:block">{L("每个飞书机器人拥有独立工作区、成员白名单与 Agent 门禁", "Each Lark bot has its own workspace, allowlist, and safety gates")}</p>
          <div className="no-scrollbar flex min-w-0 items-center gap-1.5 overflow-x-auto sm:flex-wrap sm:gap-1">
            <button type="button" onClick={() => setRegistrationOpen(true)} disabled={!config.data || save.isPending} className="ui-press flex h-10 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl border border-zinc-200 bg-white px-3 text-[12.5px] font-medium text-zinc-800 transition-colors hover:bg-zinc-50 disabled:opacity-40 sm:order-last sm:h-7 sm:rounded-lg sm:px-2.5 sm:text-[12px] sm:text-zinc-700"><Plus size={13} className="sm:h-3 sm:w-3"/>{L("扫码创建机器人", "Scan QR to Create Bot")}</button>
            <a href="https://open.larkoffice.com/app" target="_blank" rel="noreferrer" className="flex h-10 shrink-0 items-center gap-1 whitespace-nowrap rounded-xl border border-zinc-200/70 bg-zinc-50/70 px-3 text-[12.5px] font-medium text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900 sm:h-7 sm:rounded-lg sm:border-transparent sm:bg-transparent sm:px-2 sm:text-[12px] sm:text-zinc-500">{L("飞书开发者后台", "Lark Open Platform")}<ExternalLink size={12} className="sm:h-[11px] sm:w-[11px]"/></a>
            <a href="https://open.larkoffice.com/page/launcher?from=backend_oneclick" target="_blank" rel="noreferrer" className="flex h-10 shrink-0 items-center gap-1 whitespace-nowrap rounded-xl border border-zinc-200/70 bg-zinc-50/70 px-3 text-[12.5px] font-medium text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900 sm:h-7 sm:rounded-lg sm:border-transparent sm:bg-transparent sm:px-2 sm:text-[12px]">{L("快速创建", "Quick Create")}<ExternalLink size={12} className="sm:h-[11px] sm:w-[11px]"/></a>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-y-2 border-b border-zinc-100 px-3.5 py-2.5 sm:px-4 sm:py-3">
          <div className="min-w-0">
            <h2 className="text-[16px] font-semibold text-zinc-900">{L("飞书机器人", "Lark Bots")}</h2>
            <p className="mt-0.5 truncate text-[12px] text-zinc-500">{L("每个机器人拥有独立工作区和会话", "Each bot has its own workspace and sessions")}</p>
          </div>
          <div className="col-span-2 row-start-2 flex min-w-0 flex-wrap items-center justify-start gap-1.5 sm:justify-end sm:gap-0.5">
            {onOpenRegexTriggers && <button type="button" onClick={onOpenRegexTriggers} className="flex h-10 items-center gap-1.5 whitespace-nowrap rounded-xl border border-zinc-200 bg-zinc-50 px-3 text-[12.5px] font-medium text-zinc-700 transition-colors hover:bg-zinc-100 hover:text-zinc-900 sm:h-8 sm:rounded-lg sm:px-2.5 sm:text-[12px]"><Regex size={13}/>{L("群聊正则唤起", "Group Regex Triggers")}</button>}
            <a href="https://open.larkoffice.com/app" target="_blank" rel="noreferrer" className="flex h-10 items-center gap-1.5 whitespace-nowrap rounded-xl px-2.5 text-[12.5px] font-medium text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400/50 sm:h-8 sm:rounded-lg sm:text-[12px]">{L("飞书开发者后台", "Lark Open Platform")}<ExternalLink size={12}/></a>
            <a href="https://open.larkoffice.com/page/launcher?from=backend_oneclick" target="_blank" rel="noreferrer" className="flex h-10 items-center gap-1.5 whitespace-nowrap rounded-xl px-2.5 text-[12.5px] font-medium text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400/50 sm:h-8 sm:rounded-lg sm:text-[12px]">{L("快速创建机器人", "Quick Create Bot")}<ExternalLink size={12}/></a>
            <button type="button" onClick={() => setRegistrationOpen(true)} disabled={!config.data || save.isPending} className="flex h-10 items-center gap-1.5 whitespace-nowrap rounded-xl border border-zinc-200 bg-white px-3 text-[12.5px] font-medium text-zinc-700 transition-colors hover:bg-zinc-100 disabled:opacity-40 sm:h-8 sm:rounded-lg sm:border-transparent sm:bg-transparent sm:px-2.5 sm:text-[12px]">{L("扫码创建机器人", "Scan QR to Create Bot")}<Plus size={12}/></button>
          </div>
          <span className="col-start-2 row-start-1 ml-1"><IconButton label={L("关闭", "Close")} onClick={requestClose}><X size={16}/></IconButton></span>
        </div>
      )}
      <div data-testid="lark-bot-switcher" className="flex shrink-0 items-center gap-1.5 border-b border-zinc-100 bg-zinc-50/70 px-3 py-2 sm:px-4">
        <div className="composer-toolbar-scroll flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto pr-4 no-scrollbar sm:gap-1 sm:pr-0">
          {config.data?.bots.length
            ? config.data.bots.map(bot => <button key={bot.appId} type="button" onClick={() => { setSelectedAppId(bot.appId); setStep(bot.setupComplete ? 1 : 2); }} className={`ui-press flex h-11 max-w-[230px] shrink-0 items-center gap-1.5 rounded-xl px-3 text-[13px] font-medium transition-colors touch-manipulation sm:h-8 sm:max-w-[250px] sm:rounded-lg sm:px-2.5 sm:text-[12px] ${selectedAppId === bot.appId ? 'bg-white text-zinc-900 shadow-sm ring-1 ring-zinc-200' : 'text-zinc-600 hover:bg-white/70 hover:text-zinc-800 sm:text-zinc-500'}`}>{bot.avatarUrl ? <BotAvatar url={bot.avatarUrl} size={15} className="h-[15px] w-[15px] shrink-0 rounded-sm object-cover sm:h-[13px] sm:w-[13px]"/> : <Bot size={14} className="shrink-0 sm:h-[13px] sm:w-[13px]"/>}<span title={bot.name} className="min-w-0 max-w-28 truncate sm:max-w-32">{bot.tabLabel}</span>{bot.setupComplete ? <span title={L("配置完成", "Configured")} className="flex shrink-0 items-center gap-0.5 rounded bg-emerald-50 px-1.5 py-0.5 text-[11px] font-medium text-emerald-700 sm:px-1 sm:text-[12px]"><Check size={10} className="sm:h-[9px] sm:w-[9px]"/><span className="hidden sm:inline">{L("已配置", "Configured")}</span></span> : <span className="shrink-0 rounded bg-amber-100 px-1.5 py-0.5 text-[11px] text-amber-700 sm:px-1 sm:text-[12px]">{L("待配置", "Setup")}</span>}{bot.activeListening && <span title={L("长连接已连接", "Long-connection active")} className="h-2 w-2 shrink-0 rounded-full bg-emerald-500 sm:h-1.5 sm:w-1.5"/>}</button>)
            : !config.isLoading && <span className="truncate px-1 text-[12px] text-zinc-400">{L("尚未添加机器人 · 填写下方凭证即可创建", "No bots yet — fill in credentials below")}</span>}
        </div>
        <button type="button" data-testid="lark-add-bot-btn" onClick={() => { setSelectedAppId(''); setStep(1); }} className={`ui-press flex h-11 shrink-0 items-center gap-1 rounded-xl border px-3 text-[13px] font-medium transition-colors touch-manipulation sm:h-8 sm:rounded-lg sm:border-transparent sm:px-2.5 sm:text-[12px] ${selectedAppId === '' ? 'border-zinc-300 bg-white text-zinc-900 shadow-sm ring-1 ring-zinc-200' : 'border-zinc-200/80 bg-white text-zinc-700 hover:bg-white/70 hover:text-zinc-900 sm:bg-transparent sm:text-zinc-500'}`}><Plus size={14} className="sm:h-[13px] sm:w-[13px]"/><span className="sm:hidden">{L("新增", "Add")}</span><span className="hidden sm:inline">{L("新增机器人", "Add Bot")}</span></button>
      </div>
      <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto overscroll-contain px-3.5 py-3.5 sm:px-5 sm:py-4">
        <DeferredMount placeholder={<div className="min-h-[320px]"><DeferredSkeleton/></div>}>
        {config.isLoading ? <div className="space-y-2.5"><div className="h-11 ui-skeleton rounded-md bg-zinc-100 sm:h-9"/><div className="h-11 ui-skeleton rounded-md bg-zinc-100 sm:h-9"/><div className="h-11 ui-skeleton rounded-md bg-zinc-100 sm:h-9"/></div> : <>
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
                label: <><span className={`inline-grid h-4 w-4 shrink-0 place-items-center rounded-full text-[11px] font-semibold transition-colors ${step === 1 ? 'bg-zinc-900 text-white' : 'bg-zinc-200 text-zinc-600'}`}>1</span><span className="truncate">{L("飞书与白名单", "Lark & Access")}</span></>
              },
              {
                value: '2',
                disabled: !current && !larkStageValid,
                label: <><span className={`inline-grid h-4 w-4 shrink-0 place-items-center rounded-full text-[11px] font-semibold transition-colors ${step === 2 ? 'bg-zinc-900 text-white' : 'bg-zinc-200 text-zinc-600'}`}>2</span><span className="truncate">{L("Agent 与门禁", "Agent & Gates")}</span></>
              }
            ]}
          />
          <p className="-mt-1 text-[12px] leading-5 text-zinc-400 sm:leading-4">{step === 1 ? L("点「下一步」继续配置 Agent，最后点「保存」才会一次性生效；指定成员和机器人的姓名在实际使用时再校验。", "Click Next to configure Agent settings, then Save to apply. Member and bot names are resolved on demand.") : L("Agent 配置不影响长连接；收到消息时才会校验运行配置。", "Agent settings don't interrupt long-connection; runtime checks occur when messages arrive.")}</p>
          {step === 1 ? <>
          {current && (
            <div className="flex flex-col gap-2.5 rounded-xl border border-zinc-200 bg-zinc-50/70 px-3.5 py-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:py-2.5">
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
            </div>
          )}
          <div className="grid gap-3 sm:grid-cols-2"><label className="block"><span className="text-[12px] font-medium text-zinc-700">{L("机器人名称", "Bot Name")}</span><Input size="large" value={name} readOnly variant="filled" placeholder={L("校验凭证后自动识别", "Auto-detected after verifying credentials")} className="mt-1.5 font-mono text-[12px]"/></label><label className="block"><span className="text-[12px] font-medium text-zinc-700">App ID</span><Input size="large" value={appId} onChange={event => { setAppId(event.target.value); setName(''); }} placeholder="cli_xxx" autoComplete="off" className="mt-1.5 font-mono text-[12px]"/></label></div>
          <div className="overflow-hidden rounded-xl border border-zinc-200 bg-white">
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
            <div className="space-y-3 border-t border-zinc-100 px-4 py-3.5">
              {authForm.authMode === 'app_secret' ? (
                <label className="block">
                  <span className="flex items-center text-[12px] font-medium text-zinc-700">
                    App Secret
                    {hasSavedAppSecret(current) && <span className="ml-2 font-normal text-zinc-400">{L("留空不修改", "Leave blank to keep unchanged")}</span>}
                  </span>
                  <Input.Password
                    size="large"
                    value={authForm.appSecret}
                    onChange={event => updateAuthForm({ appSecret: event.target.value })}
                    visibilityToggle={{ visible: showSecret, onVisibleChange: setShowSecret }}
                    iconRender={visible => visible ? <EyeOff size={13}/> : <Eye size={13}/>}
                    placeholder={hasSavedAppSecret(current) ? L("已保存", "Saved") : L("输入 App Secret", "Enter App Secret")}
                    autoComplete="new-password"
                    className="mt-1.5 font-mono text-[12px]"
                  />
                </label>
              ) : (
                <>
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
                            className="mt-1.5 font-mono text-[12px]"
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
                            className="mt-1.5 font-mono text-[12px]"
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
                            className="mt-1.5 font-mono text-[12px]"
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
                          className="mt-1.5 font-mono text-[12px]"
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
                            className="mt-1.5 font-mono text-[12px]"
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
                        <Switch size="small" checked={authForm.clearAppSecret} onChange={checked => updateAuthForm({ clearAppSecret: checked })}/>
                      </div>
                    </div>
                  )}
                </>
              )}
              <div className="border-t border-zinc-100 pt-1.5 sm:pt-2.5">
                <button
                  type="button"
                  onClick={() => setAdvancedDomainOpen(open => !open)}
                  className="flex min-h-[44px] w-full items-center gap-1.5 rounded-lg text-left text-[13px] font-medium text-zinc-600 hover:text-zinc-900 sm:min-h-0 sm:w-auto sm:text-[12px] sm:text-zinc-500"
                >
                  {advancedDomainOpen ? <ChevronDown size={14} className="shrink-0"/> : <ChevronRight size={14} className="shrink-0"/>}
                  <span>{L("高级域名设置（Lark 国际版 / 私有部署可选）", "Advanced Domain Settings (Lark Global / Custom)")}</span>
                </button>
                {advancedDomainOpen && (
                  <div className="mt-2.5 grid gap-3 sm:grid-cols-2">
                    <label className="block">
                      <span className="text-[12px] font-medium text-zinc-700">{L("OpenAPI 域名", "OpenAPI Domain")} <span className="font-normal text-zinc-400">{L("可选", "Optional")}</span></span>
                      <Input
                        size="middle"
                        value={authForm.domain}
                        onChange={event => updateAuthForm({ domain: event.target.value })}
                        placeholder="https://open.feishu.cn"
                        autoComplete="off"
                        className="mt-1.5 font-mono text-[12px]"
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
                        className="mt-1.5 font-mono text-[12px]"
                      />
                    </label>
                  </div>
                )}
              </div>
            </div>
          </div>
          <div><span className="text-[12px] font-medium text-zinc-700">{L("工作区", "Workspace")} <span className="font-normal text-zinc-400">{L("可选", "Optional")}</span></span><div className="flex items-start gap-2"><div className="min-w-0 flex-1"><SuggestedValueInput value={workspace} onChange={setWorkspace} label={L("工作区", "Workspace")} placeholder={L("留空使用默认工作目录", "Leave blank for default workspace")} suggestion={defaultWorkspace} suggestionLabel={L("使用默认工作目录", "Use default workspace")}/></div><button type="button" disabled={!capabilities.data?.directoryPicker || pickWorkspace.isPending} onClick={() => pickWorkspace.mutate()} className="mt-1.5 flex h-11 shrink-0 items-center gap-1.5 rounded-xl border border-zinc-300 bg-white px-3 text-[12.5px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-40 sm:h-10 sm:rounded-lg sm:text-[12px]"><FolderOpen size={14} className="sm:h-[13px] sm:w-[13px]"/>{capabilities.data?.directoryPicker ? L("选择", "Browse") : L("仅支持 Mac", "macOS only")}</button></div><p className="mt-1 text-[12px] leading-4 text-zinc-400">{L("留空时使用所选 Agent 的默认工作目录；路径位于 AgentDock 服务所在机器。", "Uses the Agent's default directory if empty (path on the AgentDock host).")}</p></div>
          <div className="block"><span className="text-[12px] font-medium text-zinc-700">{L("Web 访问地址", "Web Base URL")} <span className="font-normal text-zinc-400">{L("可选", "Optional")}</span></span><WebBaseUrlInput value={webBaseUrl} onChange={setWebBaseUrl}/><p className="mt-1 text-[12px] leading-4 text-zinc-400">{L("配置后，飞书卡片底部会显示“查看详情”链接，指向该域名下的会话 Trace 页面。", "Adds a \"View Details\" link at the bottom of Lark cards pointing to this host.")}</p></div>
          <button type="button" disabled={!authReady || inspect.isPending} onClick={() => inspect.mutate()} className="ui-press flex h-11 w-full items-center justify-center gap-2 rounded-xl border border-zinc-300 bg-white text-[13px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-40 sm:h-9 sm:rounded-md sm:text-[12px]">{inspect.isPending ? <RefreshCw size={13} className="animate-spin"/> : <Bot size={14} className="sm:h-3 sm:w-3"/>}{L("校验凭证并识别机器人名称", "Verify credentials and detect bot name")}</button>
          <div className="overflow-hidden rounded-xl border border-zinc-200 bg-white">
            <SettingRow title={L("可使用机器人的成员", "Allowed Users")} description={L("输入飞书真实姓名；收到消息时再解析为稳定的 open_id，不读取邮箱。", "Enter full Lark names; resolved to stable open_id on arrival without reading emails.")}>
              <RowSegmented ariaLabel={L("可使用机器人的成员", "Allowed Users")} value={restrictUsers ? 'restricted' : 'all'} onChange={value => setRestrictUsers(value === 'restricted')} options={[{ value: 'all', label: L("所有人", "Everyone") }, { value: 'restricted', label: L("指定成员", "Specific Members") }]}/>
            </SettingRow>
            {restrictUsers && <div className="border-t border-zinc-100 px-4 pb-3.5 pt-3">
              {Boolean(current?.allowedEmails.length && !current.allowedUsers.length) && <div className="mb-2 border-l-2 border-amber-400 bg-amber-50 px-2.5 py-2 text-[12px] leading-5 text-amber-800">{L("检测到旧邮箱白名单。请重新填写真实姓名；保存后改用姓名白名单，使用时解析 open_id，停止查询通讯录。", "Legacy email allowlist detected. Re-enter full names to migrate to name-based open_id resolution.")}</div>}
              <div><div className="text-[12px] font-medium text-zinc-500">{L("成员真实姓名", "Member full name")}</div><MemberNameTagInput value={allowedUserNames} onChange={setAllowedUserNames} placeholder={L("输入姓名后按 Enter", "Type name and press Enter")}/><p className="mt-1 text-[12px] leading-5 text-zinc-400">{L("支持 Enter、逗号或粘贴多行生成标签。保存时不查询群成员；使用时精确匹配，找不到或重名时拒绝访问。", "Press Enter, comma, or paste lines to add tags. Exact match enforced at runtime.")}</p></div>
            </div>}
          </div>
          <div className="overflow-hidden rounded-xl border border-zinc-200 bg-white">
            <SettingRow title={L("可调用机器人的其他机器人", "Allowed Peer Bots")} description={L("输入机器人名称；收到调用时再在群成员中解析 open_id。", "Enter bot names; resolved in group members when invoked.")}>
              <RowSegmented ariaLabel={L("可调用机器人的其他机器人", "Allowed Peer Bots")} value={peerBotsAllowed ? 'all' : 'restricted'} onChange={value => setPeerBotsAllowed(value === 'all')} options={[{ value: 'all', label: L("所有机器人", "All Bots") }, { value: 'restricted', label: L("指定机器人", "Specific Bots") }]}/>
            </SettingRow>
            {!peerBotsAllowed && <div className="border-t border-zinc-100 px-4 pb-3.5 pt-3">
              <div><div className="text-[12px] font-medium text-zinc-500">{L("机器人名称", "Bot Name")}</div><MemberNameTagInput value={allowedBotNames} onChange={setAllowedBotNames} placeholder={L("输入机器人名称后按 Enter", "Type bot name and press Enter")}/></div>
            </div>}
          </div>
          <div className="overflow-hidden rounded-xl border border-zinc-200 bg-white">
            <div className="px-4 py-3">
              <div className="text-[14px] font-medium text-zinc-900">{L("Trace 卡片", "Trace Card")}</div>
              <div className="mt-0.5 text-[12px] leading-5 text-zinc-500">{L("控制任务过程中推送的 trace 卡片如何渲染与刷新。", "Control how live trace cards render and refresh during execution.")}</div>
            </div>
            <SettingRow inline title={L("静默回复（不显示 trace 卡片）", "Quiet Reply (hide trace cards)")} description={L("不发送 trace 卡片，任务结束时由服务自动把最终回复以文本发送到会话；Agent 会被提示如何在本模式下 @ 他人。", "Skips live trace cards and sends only the final plain reply when done.")}>
              <Switch size="small" checked={quietReply} onChange={() => setQuietReply(value => !value)}/>
            </SettingRow>
            <SettingRow
              inline
              title={L("表情回应", "Emoji Reactions")}
              description={L("默认开启：收到消息时自动贴确认表情，并响应用户在机器人消息上添加的表情确认/触发；关闭后不再贴 ack 表情，也忽略该机器人的入站表情事件。", "On by default: adds an acknowledgement emoji on arrival and handles emoji confirmations/triggers on bot messages. Turn off to suppress ack emojis and ignore inbound reaction events for this bot.")}
            >
              <Switch size="small" aria-label={L("表情回应", "Emoji Reactions")} checked={reactionResponseEnabled} onChange={() => setReactionResponseEnabled(value => !value)}/>
            </SettingRow>
            <SettingRow
              inline
              title={L("显示排队信息卡片", "Show Queued Status Card")}
              description={L("默认开启：会话忙时展示排队卡片（静默模式下发送排队文本）并提示前面任务数；关闭后排队阶段静默等待，进入执行（running）后才建卡，且不提示前面任务数。与「静默回复」的区别：静默回复隐藏全程所有卡片，本开关仅隐藏排队阶段。", "On by default: shows a queued card (or queued text in Quiet Reply) with the ahead count while busy. Turn off to stay silent while queued and create the execution card only when running starts, without ahead-count notices. Unlike Quiet Reply (hides all cards), this only hides the queued phase.")}
            >
              <Switch size="small" aria-label={L("显示排队信息卡片", "Show Queued Status Card")} checked={showQueuedCard} onChange={() => setShowQueuedCard(value => !value)}/>
            </SettingRow>
            {!quietReply && <>
              <SettingRow inline title={L("过程卡片 @ 提及用户", "Mention User on Progress Cards")} description={L("默认关闭：仅在任务完成、失败、中断或需要确认时 @ 用户，避免执行期间反复打扰；开启后排队与流式过程卡片也会 @ 用户。", "Off by default: only mentions the user on terminal or confirmation cards (completed, failed, interrupted, or approval) to avoid noisy alerts while running. Enable to also mention on queued and live progress cards.")}>
                <Switch size="small" aria-label={L("过程卡片 @ 提及用户", "Mention User on Progress Cards")} checked={mentionOnProgressCard} onChange={() => setMentionOnProgressCard(value => !value)}/>
              </SettingRow>
              <SettingRow title={L("飞书推送间隔", "Push Interval")} description={L("500-20000 ms；心跳消息的最短间隔。", "500–20000 ms; minimum interval between card updates.")}>
                <InputNumber<number> size="middle" min={500} max={20000} step={100} value={pushIntervalMs} onChange={value => setPushIntervalMs(value ?? 1000)} suffix="ms" className="!w-full min-[520px]:!w-40 font-mono"/>
              </SettingRow>
              <SettingRow title={L("Trace 阶段上限", "Trace Step Limit")} description={L(`默认 ${defaultLarkTraceLimit}；心跳渲染时最多保留最近 N 个执行阶段，超过飞书 24KB / 180 组件限制时仍会自动裁剪较早记录。`, `Default ${defaultLarkTraceLimit}; keeps the last N execution steps while auto-trimming under Lark's 24KB / 180 element limit.`)}>
                <InputNumber size="middle" min={1} max={200} step={1} precision={0} value={traceLimit === '' ? null : Number(traceLimit)} onChange={value => setTraceLimit(value == null ? '' : String(value))} className="!w-full min-[520px]:!w-40 font-mono"/>
              </SettingRow>
              {showQueuedCard && <>
                <SettingRow
                  title={L("排队卡片「引导」行为", "Queued Card \"Steer\" Behavior")}
                  description={queuedSteerMode === 'mid-turn'
                    ? L("优先通过 ACP 轮中引导直接向当前执行轮次注入新指引，不打断运行中的任务；底层不支持或工具风险策略不一致时默认安全保持排队。", "Injects queued guidance into the active turn via ACP without interrupting it; safely keeps queued if unsupported or risk policies differ.")
                    : L("点击「引导」时直接打断当前执行轮次，并立刻将排队消息置顶作为新一轮执行。", "Interrupts the active turn and immediately promotes the queued message into a new turn.")}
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
                  description={L("默认关闭：若底层 Agent 不支持轮中引导或工具风险策略不一致，保持消息继续排队并给出非破坏性提示，绝不意外打断当前执行。", "Off by default: keeps the message queued with a non-destructive notice when unsupported or risk policies mismatch, without interrupting the running turn.")}
                >
                  <Switch size="small" checked={queuedSteerFallbackToInterrupt} onChange={() => setQueuedSteerFallbackToInterrupt(value => !value)}/>
                </SettingRow>}
              </>}
            </>}
          </div>
          <LarkTurnSyncControls value={turnSync} onChange={setTurnSync} variant="settings"/>
          <div className="overflow-hidden rounded-xl border border-zinc-200 bg-white">
            <SettingRow inline className={config.data?.listeningDisabled || !larkCredentialsReady ? 'opacity-50' : ''} title={L("监听飞书消息", "Listen for Lark Messages")} description={config.data?.listeningDisabled ? L("本次启动已通过 --no-lark-listen 禁用，保存值不受影响", "Disabled by --no-lark-listen for this run; saved preference is preserved") : !larkCredentialsReady ? L("请先填写飞书凭证", "Enter Lark credentials first") : current?.activeListening ? L("长连接已连接", "Long-connection active") : !current?.setupComplete ? L("可先监听；收到消息时再校验 Agent 运行配置", "Can start listening now; Agent settings are validated when messages arrive") : L("使用长连接接收机器人消息", "Receive bot messages over WebSocket long-connection")}>
              <Switch size="small" checked={listening && !config.data?.listeningDisabled} disabled={config.data?.listeningDisabled || !larkCredentialsReady} onChange={() => setListening(value => !value)}/>
            </SettingRow>
          </div>
          </> : <>
          <div className="overflow-hidden rounded-xl border border-zinc-200 bg-white">
            <SettingRow title={L("默认 Agent", "Default Agent")} description={defaultAgentLocked ? L("硬门禁已开启，保存关闭后解锁。", "Locked while Hard Gate is active; disable Hard Gate and save to change.") : L("飞书会话默认使用的 Agent。", "Default Agent for Lark sessions.")}>
              <div className="w-full min-[520px]:w-64"><AgentSelect size="sm" popupWidth={360} agents={agents} value={defaultAgentId} disabled={defaultAgentLocked} onChange={value => { setDefaultAgentId(value); setDefaultModel(''); setDefaultReasoningEffort(''); setHardGateEnabled(false); setHookTrustConfirmed(false); }}/></div>
            </SettingRow>
            <SettingRow title={L("默认模型", "Default Model")} description={!agentOptions.isFetching && !agentOptions.data?.models.length ? L("暂未取得可选模型，保留当前配置；可尝试重新读取。", "Could not fetch model list; keeping current value. Try refreshing.") : L("由 Agent 提供，可覆盖 Agent 默认模型。", "Provided by Agent; overrides Agent default model.")}>
              <div className="w-full min-[520px]:w-64"><CompactSelect size="sm" popupWidth={380} options={[{ value: '', label: agentOptions.data?.defaultModel ? L(`Agent 默认 (${agentOptions.data.defaultModel})`, `Agent Default (${agentOptions.data.defaultModel})`) : L("使用 Agent 默认模型", "Use Agent Default Model") }, ...withSavedOption(agentOptions.data?.models ?? [], defaultModel).map(item => ({ value: item.id, label: item.name, meta: item.name === item.id ? undefined : item.id }))]} value={defaultModel} placeholder={L("选择默认模型", "Select default model")} disabled={!agentOptions.data?.models.length} disabledText="" onChange={value => { setDefaultModel(value); setDefaultReasoningEffort(''); }}/></div>
            </SettingRow>
            <SettingRow title={L("推理强度", "Reasoning Effort")} description={!agentOptions.isFetching && !agentOptions.data?.reasoningEfforts.length ? L("该 Agent / 模型暂未提供可选强度，保留当前配置。", "No reasoning options reported; keeping current value.") : L("由 Agent / 模型提供。", "Provided by Agent / model.")}>
              <div className="w-full min-[520px]:w-64"><CompactSelect size="sm" popupWidth={300} options={[{ value: '', label: agentOptions.data?.defaultReasoningEffort ? L(`Agent 默认 (${agentOptions.data.defaultReasoningEffort})`, `Agent Default (${agentOptions.data.defaultReasoningEffort})`) : L("使用 Agent 默认强度", "Use Agent Default Effort") }, ...withSavedOption(agentOptions.data?.reasoningEfforts ?? [], effectiveDefaultReasoningEffort).map(item => ({ value: item.id, label: item.name }))]} value={effectiveDefaultReasoningEffort} placeholder={L("选择推理强度", "Select reasoning effort")} disabled={!agentOptions.data?.reasoningEfforts.length} disabledText="" onChange={setDefaultReasoningEffort}/></div>
            </SettingRow>
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-100 px-3.5 py-2 text-[12px] text-zinc-400 sm:px-4">
              <span>{agentOptions.isFetching || refreshAgentOptions.isPending ? L("正在读取 Agent 配置…", "Loading Agent capabilities…") : L("模型与推理强度由 Agent 提供", "Models and reasoning options come from the Agent")}</span>
              <button type="button" disabled={!defaultAgentId || agentOptions.isFetching || refreshAgentOptions.isPending} onClick={() => refreshAgentOptions.mutate({ agentId: defaultAgentId, model: defaultModel || undefined })} className="ui-press flex h-10 shrink-0 items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 text-[12.5px] font-medium text-zinc-600 hover:bg-zinc-100 disabled:opacity-40 sm:h-7 sm:rounded sm:border-transparent sm:bg-transparent sm:px-1.5 sm:text-[12px] sm:font-normal sm:text-zinc-500"><RefreshCw size={12}/>{L("重新读取", "Refresh")}</button>
            </div>
            {(agentOptions.data?.warning || agentOptions.isError || refreshAgentOptions.isError) && <p role="status" className="mx-4 mb-3 border-l-2 border-amber-300 bg-amber-50 px-2 py-1.5 text-[12px] leading-5 text-amber-800">{agentOptions.data?.warning ?? L("Agent 配置请求失败，请检查服务连接后重新读取。", "Failed to load Agent config; check server connection and refresh.")}</p>}
          </div>
          <div><span className="text-[12px] font-medium text-zinc-700">{L("预注入 Prompt", "Pre-injected Prompt")} <span className="font-normal text-zinc-400">{L("可选，Markdown", "Optional, Markdown")}</span></span><Suspense fallback={<div className="mt-1.5 rounded-md border border-zinc-200 bg-zinc-50 p-3 text-[12px] text-zinc-400">{L("正在加载编辑器…", "Loading editor…")}</div>}><PromptEditor value={preInjectPrompt} onChange={setPreInjectPrompt} aiContext={promptAiContext} resetKey={selectedAppId ?? ''}/></Suspense><p className="mt-1 text-[12px] leading-5 text-zinc-400">{L("每轮飞书对话都会在用户请求前隐式注入，不会在 Agent 聊天记录中重复显示为用户消息。", "Implicitly prepended to every Lark turn without duplicating in user chat history.")}</p></div>
          <div className="overflow-hidden rounded-xl border border-zinc-200 bg-white">
            <SettingRow title={L("群聊主流消息的会话范围", "Main Group Thread Scope")} description={groupSessionScope === 'chat' ? L("普通群主流消息全群共享同一上下文（默认）；话题内消息始终按话题隔离。", "Main chat shares one context across the group (default); threads stay isolated.") : L("普通群主流消息按发送人各自隔离上下文；话题内消息始终按话题隔离。", "Main chat isolates context per sender; threads stay isolated.")}>
              <RowSegmented ariaLabel={L("群聊主流消息的会话范围", "Main Group Thread Scope")} value={groupSessionScope} onChange={v => setGroupSessionScope(v as 'user' | 'chat')} options={[{ value: 'chat', label: L("全群共享", "Shared Group") }, { value: 'user', label: L("按人隔离", "Per Sender") }]}/>
            </SettingRow>
            <SettingRow inline title={L("启用 Agent 群协作工具", "Enable Group Collaboration Tools")} description={L("允许 Agent 在当前飞书群发现其他已配置 Agent，并读取增量消息。", "Allows the Agent to discover peer bots and read incremental group messages.")}>
              <Switch size="small" checked={groupToolsEnabled} onChange={() => { const next = !groupToolsEnabled; setGroupToolsEnabled(next); if (!next) setGroupToolsAllowSend(false); }}/>
            </SettingRow>
            {groupToolsEnabled && <SettingRow inline title={L("允许 Agent 发消息与 @交接", "Allow Sending Messages & @Handovers")} description={L("关闭后仅保留 self、peers、messages 和 wait 只读能力。", "When off, restricts tools to read-only self, peers, messages, and wait.")}>
              <Switch size="small" checked={groupToolsAllowSend} onChange={() => setGroupToolsAllowSend(value => !value)}/>
            </SettingRow>}
            <div className="flex items-start gap-1.5 border-t border-zinc-100 px-4 py-3 text-[12px] leading-5 text-zinc-500"><Info size={14} className="mt-0.5 shrink-0"/><span>{L("缺少群成员、消息或发消息权限时，Agent 会停止对应操作并给出管理员授权链接；不会索要 App Secret。", "If permissions are missing, the Agent halts and displays an admin auth link without asking for App Secret.")}</span></div>
          </div>
          <div className="overflow-hidden rounded-xl border border-zinc-200 bg-white">
            <SettingRow inline title={L("启用高危操作门禁", "Enable High-Risk Safety Gate")} description={L("启用后强制开启软门禁，并可继续配置 Hook 硬门禁。", "Enforces Soft Gate and optionally enables Hook-based Hard Gate.")}>
              <Switch size="small" checked={gateEnabled} onChange={() => { const next = !gateEnabled; setGateEnabled(next); if (!next) setHardGateEnabled(false); }}/>
            </SettingRow>
          </div>
          {gateEnabled && <div className="rounded-xl border border-zinc-200 bg-zinc-50/70 p-3">
            <div className="px-1 text-[14px] font-medium text-zinc-900">{L("高危操作门禁", "High-Risk Operation Gate")}</div>
            <p className="mt-1 px-1 text-[12px] leading-5 text-zinc-500">{L("不在允许名单内的发送人会收到软门禁 Prompt；开启硬门禁后，再通过 ACP 权限层和 Agent 原生工具调用 Hook 拦截。", "Users outside the high-risk allowlist receive soft-gate guardrails; Hard Gate blocks via ACP & native hooks.")}</p>
            <div className="mt-3"><div className="text-[12px] font-medium text-zinc-700">{L("允许执行高危操作的成员", "High-Risk Allowed Users")} <span className="font-normal text-zinc-400">{L("留空则继承普通成员名单", "Leave empty to inherit regular allowlist")}</span></div><p className="mt-0.5 text-[12px] leading-5 text-zinc-500">{L("输入真实姓名，保存时解析为 open_id。", "Enter full names; resolved to open_id on save.")}</p>
              {legacyHighRiskNeedsMigration && <div className="mt-2 border-l-2 border-amber-400 bg-amber-50 px-2.5 py-2 text-[12px] leading-5 text-amber-800">{L("检测到旧高危邮箱名单。请重新选择成员后再保存，避免意外扩大高危权限。", "Legacy email list detected. Re-select allowed users before saving.")}</div>}
              <MemberNameTagInput value={highRiskAllowedUserNames} onChange={setHighRiskAllowedUserNames} placeholder={L("输入姓名后按 Enter", "Type name and press Enter")}/>
            </div>
            <div className="mt-3 block">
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
                <Input.TextArea id="lark-high-risk-pattern" value={highRiskPattern} onChange={event => setHighRiskPattern(event.target.value)} autoSize={{ minRows: 4, maxRows: 10 }} status={highRiskPatternValidation.valid ? undefined : 'error'} className="font-mono text-[12px] leading-5"/>
              </div>
              {!highRiskPatternValidation.valid && <p className="mt-1.5 flex items-start gap-1 text-[12px] leading-5 text-red-600"><AlertTriangle size={12} className="mt-0.5 shrink-0"/>{highRiskPatternValidation.error}</p>}
            </div>
            <div className="mt-3 overflow-hidden rounded-lg border border-zinc-200 bg-white">
              <SettingRow inline title={L("软门禁", "Soft Gate")} description={L("门禁启用后固定开启，隐式注入禁止绕过的安全 Prompt。", "Always active when gating is enabled; injects strict safety rules.")}>
                <Switch size="small" checked disabled/>
              </SettingRow>
              <SettingRow inline className={!hookStatus.data?.installed && !hardGateEnabled ? 'opacity-60' : ''} title={L("硬门禁", "Hard Gate")} description={hookStatus.data?.installed ? L("Hook 已配置，可以开启硬门禁。", "Hook configured — Hard Gate is ready to enable.") : agentSelectionSaved ? hookStatus.data?.reason ?? L("请先检测并配置 Hook。", "Detect and configure Hook first.") : L("点击下方按钮会先保存当前默认 Agent，再检测并配置 Hook。", "Saves the default Agent first, then detects and installs the Hook.")}>
                <Switch size="small" checked={hardGateEnabled} disabled={!hardGateCanToggle} onChange={() => setHardGateEnabled(value => !value)}/>
              </SettingRow>
            </div>
            {hardGateHookMissing && <div className="mt-2 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-2 text-[12px] leading-5 text-amber-800">{L("已保存的硬门禁 Hook 当前未检测到。其他设置仍可保存；如需恢复硬门禁，请先关闭上方开关，再重新检测并配置 Hook。", "Saved Hard Gate hook was not detected. Toggle off above and re-run detection to restore it.")}</div>}
            <button type="button" disabled={!current || hardGateEnabled || installHook.isPending || legacyHighRiskNeedsMigration || !workspace.trim() || !highRiskPatternValidation.valid || hookStatus.data?.supported === false} onClick={() => installHook.mutate()} className="ui-press mt-3 flex h-11 w-full items-center justify-center gap-2 rounded-xl border border-zinc-300 bg-white text-[13px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-40 sm:h-9 sm:rounded-md sm:text-[12px]"><Wrench size={14} className="sm:h-[13px] sm:w-[13px]"/>{installHook.isPending ? L("正在检测并配置 Hook", "Detecting & configuring Hook") : hookStatus.data?.installed ? L("重新检测并配置 Hook", "Re-detect & Configure Hook") : L("检测并配置 Hook", "Detect & Configure Hook")}</button>
            {hookStatus.data?.supported === false && <div className="mt-2 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-2 text-[12px] leading-5 text-amber-800">{hookStatus.data.reason}</div>}
            {hookStatus.data?.trustInstructions && <div className="mt-2 rounded-md border border-zinc-200 bg-white px-3 py-2 text-[12px] leading-5 text-zinc-500">{hookStatus.data.trustInstructions}</div>}
          </div>}
          </>}
        </>}
        </DeferredMount>
        {savedBanner && <div role="status" className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-[12px] font-medium text-emerald-800"><CheckCircle2 size={14} className="shrink-0 text-emerald-600"/><span>{savedBanner}</span></div>}
        {formError && <div className="rounded-md border border-red-100 bg-red-50 px-2.5 py-2 text-[12px] leading-4 text-red-700"><div>{formError.message}</div>{permissionRelatedError && permissionSettingsUrl && <a href={permissionSettingsUrl} target="_blank" rel="noreferrer" className="mt-2 inline-flex items-center gap-1 font-medium text-red-800 underline decoration-red-300 underline-offset-2 hover:text-red-950">{L("打开当前机器人的权限配置", "Open bot permission settings")}<ExternalLink size={11}/></a>}</div>}
      </div>
      <div data-testid="lark-config-footer" className="flex shrink-0 items-center gap-2 border-t border-zinc-100 bg-white px-3.5 py-2.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-5 sm:py-3">
        {current ? <button type="button" onClick={() => { remove.reset(); setConfirmation('delete'); }} className="ui-press flex h-11 shrink-0 items-center justify-center gap-1.5 rounded-xl border border-red-200/70 bg-red-50/40 px-3 text-[13px] font-medium text-red-600 hover:bg-red-50 sm:h-auto sm:rounded-md sm:border-transparent sm:bg-transparent sm:px-2 sm:py-1.5 sm:text-[12px]"><Trash2 size={14} className="sm:h-[13px] sm:w-[13px]"/><span className="sm:hidden">{L("删除", "Delete")}</span><span className="hidden sm:inline">{L("删除配置", "Delete Bot")}</span></button> : <span className="hidden text-[12px] text-zinc-400 sm:inline">{L("App ID 将作为唯一主键，不能重复配置", "App ID must be unique and cannot be duplicated")}</span>}
        <div className="ml-auto flex min-w-0 flex-1 items-center justify-end gap-2 sm:flex-none sm:gap-1.5">
          {step === 2 && <button type="button" onClick={() => setStep(1)} className="ui-press h-11 shrink-0 rounded-xl border border-zinc-200 px-3.5 text-[13.5px] font-medium text-zinc-700 hover:bg-zinc-100 sm:h-auto sm:rounded-md sm:border-transparent sm:px-3 sm:py-1.5 sm:text-xs sm:text-zinc-600">{L("上一步", "Back")}</button>}
          {!embedded && <button type="button" onClick={requestClose} className="ui-press h-11 shrink-0 rounded-xl border border-zinc-200 px-3.5 text-[13.5px] font-medium text-zinc-700 hover:bg-zinc-100 sm:h-auto sm:rounded-md sm:border-transparent sm:px-3 sm:py-1.5 sm:text-xs sm:text-zinc-600">{step === 2 && current && !current.setupComplete ? L("稍后完成", "Finish Later") : L("取消", "Cancel")}</button>}
          <button type="submit" disabled={!canSave || save.isPending} className="ui-press h-11 min-w-[96px] flex-1 rounded-xl bg-zinc-900 px-4 text-[14px] font-medium text-white hover:bg-zinc-700 active:scale-[.98] disabled:cursor-not-allowed disabled:opacity-35 sm:h-auto sm:min-w-20 sm:flex-none sm:rounded-md sm:px-3 sm:py-1.5 sm:text-xs">{save.isPending ? L("保存中", "Saving") : agentCapabilitiesPending ? L("读取模型中", "Loading models") : advancesToAgentStep ? L("下一步", "Next") : L("保存", "Save")}</button>
        </div>
      </div>
    </form>
  );

  return <>
    <ExitGate open={registrationOpen}>
      <LarkRegistrationDialog
        onClose={() => { setRegistrationOpen(false); void qc.invalidateQueries({ queryKey: ['lark-config'] }); }}
        onComplete={result => {
          qc.setQueryData(['lark-config'], result.config);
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
