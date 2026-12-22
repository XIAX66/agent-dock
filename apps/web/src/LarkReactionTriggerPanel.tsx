import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Switch } from 'antd';
import {
  Check,
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  Pause,
  RefreshCw,
  Sparkles
} from 'lucide-react';
import {
  api,
  type LarkAvatarConfigRecord,
  type LarkAvatarReactionMultiBotMode,
  type LarkAvatarReactionRoute,
  type LarkAvatarReactionSessionScope,
  type LarkAvatarReactionTargetScope,
  type LarkConfig
} from './api';
import { useCompanion } from './companion/useCompanion';
import { HoverTooltip } from './HoverTooltip';
import { useBi, useLocale } from './i18n';
import {
  DEFAULT_LARK_AVATAR_REACTION_MULTI_BOT_MODE,
  DEFAULT_LARK_AVATAR_REACTION_SESSION_SCOPE,
  DEFAULT_LARK_AVATAR_REACTION_TARGET_SCOPE,
  DEFAULT_LARK_AVATAR_REACTION_TRIGGER_EMOJI,
  getLarkAvatarReactionMultiBotOptions,
  getLarkAvatarReactionRouteOptions,
  getLarkAvatarReactionSessionScopeOptions,
  getLarkAvatarReactionTargetScopeOptions,
  normalizeLarkAvatarReactionBotAppIds,
  normalizeLarkAvatarReactionMultiBotMode,
  normalizeLarkAvatarReactionRoute,
  normalizeLarkAvatarReactionSessionScope,
  normalizeLarkAvatarReactionTargetScope
} from './lark-avatar-config-form';
import { reactionEmojiListPayload, resolveReactionTriggerEmojis } from './lark-avatar-emoji';
import { reactionOutcomeLabel, reactionSourceStatus, reactionStateLabel } from './lark-avatar-reaction-diagnostics';
import { ReactionTriggerEmojiCard } from './ReactionEmojiPicker';
import { useSettingsDeepLink, useSettingsDirtyGuard } from './settings/settings-context';
import {
  SettingsCard,
  SettingsDisclosureSection,
  SettingsEmptyOrErrorCard,
  SettingsPipelineStrip,
  SettingsSectionHeader,
  SettingsStatusPill
} from './settings/SettingsPrimitives';
import { SlidingSegmented } from './ui-controls';

const errorText = (error: unknown) => (error instanceof Error ? error.message : error ? String(error) : '');

const fullTime = (value: string) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? ''
    : date.toLocaleString([], { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
};

function ReactionSegmented<T extends string>({
  value,
  onChange,
  options,
  className = '',
  ariaLabel
}: {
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

export interface LarkReactionTriggerPanelProps {
  larkConfig?: LarkConfig;
  larkConfigPending?: boolean;
  embedded?: boolean;
  onClose(): void;
  onOpenBot(appId: string, step: 1 | 2, options?: { openDisplay?: boolean }): void;
}

interface ReactionFormSnapshot {
  reactionTriggerEnabled: boolean;
  reactionTriggerEmojisKey: string;
  reactionTriggerRoute: LarkAvatarReactionRoute;
  reactionTriggerIgnoreBots: boolean;
  reactionTriggerBotAppIdsKey: string;
  reactionTriggerTargetScope: LarkAvatarReactionTargetScope;
  reactionTriggerDirected: boolean;
  reactionTriggerMultiBotMode: LarkAvatarReactionMultiBotMode;
  reactionSessionScope: LarkAvatarReactionSessionScope;
  reactionReplyEnabled: boolean;
  reactionReplyMode: 'reply' | 'thread';
}

export function buildLarkReactionTriggerSavePayload(input: {
  reactionTriggerEnabled: boolean;
  reactionTriggerEmojis: readonly string[];
  reactionTriggerRoute: LarkAvatarReactionRoute;
  reactionTriggerIgnoreBots: boolean;
  reactionTriggerBotAppIds: string[];
  reactionTriggerTargetScope: LarkAvatarReactionTargetScope;
  reactionTriggerDirected: boolean;
  reactionTriggerMultiBotMode: LarkAvatarReactionMultiBotMode;
  reactionSessionScope: LarkAvatarReactionSessionScope;
  reactionReplyEnabled: boolean;
  reactionReplyMode: 'reply' | 'thread';
}) {
  return {
    reactionTriggerEnabled: input.reactionTriggerEnabled,
    ...reactionEmojiListPayload(input.reactionTriggerEmojis),
    reactionTriggerRoute: input.reactionTriggerRoute,
    reactionTriggerIgnoreBots: input.reactionTriggerIgnoreBots,
    reactionTriggerBotAppIds: input.reactionTriggerBotAppIds,
    reactionTriggerTargetScope: input.reactionTriggerTargetScope,
    reactionTriggerDirected: input.reactionTriggerDirected,
    reactionTriggerMultiBotMode: input.reactionTriggerMultiBotMode,
    reactionSessionScope: input.reactionSessionScope,
    reactionReplyEnabled: input.reactionReplyEnabled,
    reactionReplyMode: input.reactionReplyMode
  };
}

const DEFAULT_SNAPSHOT: ReactionFormSnapshot = {
  reactionTriggerEnabled: false,
  reactionTriggerEmojisKey: '',
  reactionTriggerRoute: 'main',
  reactionTriggerIgnoreBots: true,
  reactionTriggerBotAppIdsKey: '',
  reactionTriggerTargetScope: DEFAULT_LARK_AVATAR_REACTION_TARGET_SCOPE,
  reactionTriggerDirected: true,
  reactionTriggerMultiBotMode: DEFAULT_LARK_AVATAR_REACTION_MULTI_BOT_MODE,
  reactionSessionScope: DEFAULT_LARK_AVATAR_REACTION_SESSION_SCOPE,
  reactionReplyEnabled: false,
  reactionReplyMode: 'reply'
};

export function LarkReactionTriggerPanel({
  larkConfig,
  larkConfigPending = false,
  embedded = false,
  onClose,
  onOpenBot
}: LarkReactionTriggerPanelProps) {
  const L = useBi();
  const locale = useLocale();
  const qc = useQueryClient();
  const { deepLink, inSettingsCenter, navigateDeep, onAdopt } = useSettingsDeepLink('lark');
  const companion = useCompanion();

  const avatarConfig = useQuery({
    queryKey: ['lark-avatar-config'],
    queryFn: api.larkAvatarConfig
  });
  const reactionDiagnostics = useQuery({
    queryKey: ['lark-avatar-reaction-diagnostics'],
    queryFn: () => api.larkAvatarReactionDiagnostics(8),
    staleTime: 5_000,
    refetchInterval: 10_000,
    retry: false
  });

  const [reactionTriggerEnabled, setReactionTriggerEnabled] = useState(
    () => avatarConfig.data?.config.reactionTriggerEnabled ?? false
  );
  const [reactionTriggerEmojis, setReactionTriggerEmojis] = useState<string[]>(
    () => resolveReactionTriggerEmojis(avatarConfig.data?.config)
  );
  const [reactionTriggerRoute, setReactionTriggerRoute] = useState<LarkAvatarReactionRoute>('main');
  const [reactionTriggerIgnoreBots, setReactionTriggerIgnoreBots] = useState(true);
  const [reactionTriggerBotAppIds, setReactionTriggerBotAppIds] = useState<string[]>([]);
  const [reactionTriggerTargetScope, setReactionTriggerTargetScope] = useState<LarkAvatarReactionTargetScope>(
    DEFAULT_LARK_AVATAR_REACTION_TARGET_SCOPE
  );
  const [reactionTriggerDirected, setReactionTriggerDirected] = useState(true);
  const [reactionTriggerMultiBotMode, setReactionTriggerMultiBotMode] = useState<LarkAvatarReactionMultiBotMode>(
    DEFAULT_LARK_AVATAR_REACTION_MULTI_BOT_MODE
  );
  const [reactionSessionScope, setReactionSessionScope] = useState<LarkAvatarReactionSessionScope>(
    DEFAULT_LARK_AVATAR_REACTION_SESSION_SCOPE
  );
  const [reactionReplyEnabled, setReactionReplyEnabled] = useState(false);
  const [reactionReplyMode, setReactionReplyMode] = useState<'reply' | 'thread'>('reply');

  const [reactionAdvOpen, setReactionAdvOpen] = useState(false);
  const [refreshState, setRefreshState] = useState<'idle' | 'refreshing' | 'done' | 'failed'>('idle');
  const refreshFeedbackTimer = useRef<number | null>(null);

  const [baselineSnapshot, setBaselineSnapshot] = useState<string | null>(null);
  const [remoteConfigStale, setRemoteConfigStale] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string>();
  const forceNextHydrateRef = useRef(false);
  const dirtyRef = useRef(false);

  useEffect(() => () => {
    if (refreshFeedbackTimer.current !== null) window.clearTimeout(refreshFeedbackTimer.current);
  }, []);

  const serializeForm = useCallback((snapshot: ReactionFormSnapshot) => JSON.stringify(snapshot), []);

  const hydrateFromConfig = useCallback(
    (record: LarkAvatarConfigRecord | null | undefined) => {
      const cfg = record?.config;
      if (!cfg) {
        setReactionTriggerEnabled(DEFAULT_SNAPSHOT.reactionTriggerEnabled);
        setReactionTriggerEmojis([]);
        setReactionTriggerRoute(DEFAULT_SNAPSHOT.reactionTriggerRoute);
        setReactionTriggerIgnoreBots(DEFAULT_SNAPSHOT.reactionTriggerIgnoreBots);
        setReactionTriggerBotAppIds([]);
        setReactionTriggerTargetScope(DEFAULT_SNAPSHOT.reactionTriggerTargetScope);
        setReactionTriggerDirected(DEFAULT_SNAPSHOT.reactionTriggerDirected);
        setReactionTriggerMultiBotMode(DEFAULT_SNAPSHOT.reactionTriggerMultiBotMode);
        setReactionSessionScope(DEFAULT_SNAPSHOT.reactionSessionScope);
        setReactionReplyEnabled(DEFAULT_SNAPSHOT.reactionReplyEnabled);
        setReactionReplyMode(DEFAULT_SNAPSHOT.reactionReplyMode);
        setRemoteConfigStale(false);
        setBaselineSnapshot(serializeForm(DEFAULT_SNAPSHOT));
        return;
      }

      const nextEnabled = cfg.reactionTriggerEnabled ?? false;
      const nextEmojis = resolveReactionTriggerEmojis(cfg);
      const nextRoute = normalizeLarkAvatarReactionRoute(cfg.reactionTriggerRoute);
      const nextIgnoreBots = cfg.reactionTriggerIgnoreBots ?? true;
      const nextBotAppIds = normalizeLarkAvatarReactionBotAppIds(cfg.reactionTriggerBotAppIds);
      const nextTargetScope = normalizeLarkAvatarReactionTargetScope(cfg.reactionTriggerTargetScope);
      const nextDirected = cfg.reactionTriggerDirected !== false;
      const nextMultiBotMode = normalizeLarkAvatarReactionMultiBotMode(cfg.reactionTriggerMultiBotMode);
      const nextSessionScope = normalizeLarkAvatarReactionSessionScope(cfg.reactionSessionScope);
      const nextReplyEnabled = cfg.reactionReplyEnabled ?? false;
      const nextReplyMode: 'reply' | 'thread' = cfg.reactionReplyMode === 'thread' ? 'thread' : 'reply';

      setReactionTriggerEnabled(nextEnabled);
      setReactionTriggerEmojis(nextEmojis);
      setReactionTriggerRoute(nextRoute);
      setReactionTriggerIgnoreBots(nextIgnoreBots);
      setReactionTriggerBotAppIds(nextBotAppIds);
      setReactionTriggerTargetScope(nextTargetScope);
      setReactionTriggerDirected(nextDirected);
      setReactionTriggerMultiBotMode(nextMultiBotMode);
      setReactionSessionScope(nextSessionScope);
      setReactionReplyEnabled(nextReplyEnabled);
      setReactionReplyMode(nextReplyMode);
      setRemoteConfigStale(false);

      setBaselineSnapshot(
        serializeForm({
          reactionTriggerEnabled: nextEnabled,
          reactionTriggerEmojisKey: nextEmojis.join(','),
          reactionTriggerRoute: nextRoute,
          reactionTriggerIgnoreBots: nextIgnoreBots,
          reactionTriggerBotAppIdsKey: nextBotAppIds.join(','),
          reactionTriggerTargetScope: nextTargetScope,
          reactionTriggerDirected: nextDirected,
          reactionTriggerMultiBotMode: nextMultiBotMode,
          reactionSessionScope: nextSessionScope,
          reactionReplyEnabled: nextReplyEnabled,
          reactionReplyMode: nextReplyMode
        })
      );
    },
    [serializeForm]
  );

  const currentSnapshot = useMemo(
    () =>
      serializeForm({
        reactionTriggerEnabled,
        reactionTriggerEmojisKey: reactionTriggerEmojis.join(','),
        reactionTriggerRoute,
        reactionTriggerIgnoreBots,
        reactionTriggerBotAppIdsKey: reactionTriggerBotAppIds.join(','),
        reactionTriggerTargetScope,
        reactionTriggerDirected,
        reactionTriggerMultiBotMode,
        reactionSessionScope,
        reactionReplyEnabled,
        reactionReplyMode
      }),
    [
      serializeForm,
      reactionTriggerEnabled,
      reactionTriggerEmojis,
      reactionTriggerRoute,
      reactionTriggerIgnoreBots,
      reactionTriggerBotAppIds,
      reactionTriggerTargetScope,
      reactionTriggerDirected,
      reactionTriggerMultiBotMode,
      reactionSessionScope,
      reactionReplyEnabled,
      reactionReplyMode
    ]
  );

  const dirty = baselineSnapshot !== null && currentSnapshot !== baselineSnapshot;
  dirtyRef.current = dirty;

  // 远端同步严守 dirty，未配置过分身（avatarConfig.data === null）时也用默认值完成初始化
  useEffect(() => {
    if (avatarConfig.isPending) return;
    if (!forceNextHydrateRef.current && dirtyRef.current) {
      setRemoteConfigStale(true);
      return;
    }
    forceNextHydrateRef.current = false;
    hydrateFromConfig(avatarConfig.data);
  }, [avatarConfig.isPending, avatarConfig.data?.id, avatarConfig.data?.updatedAt]); // eslint-disable-line react-hooks/exhaustive-deps

  const lastHandledDeepLinkRef = useRef<typeof deepLink>(null);

  // 深链定位：每个深链仅消费一次，避免用户手动收起折叠区后被旧深链再次展开
  useEffect(() => {
    if (!deepLink || lastHandledDeepLinkRef.current === deepLink) return;
    lastHandledDeepLinkRef.current = deepLink;
    if (
      deepLink.expandAdvancedGroup === 'reaction-trigger-advanced' ||
      deepLink.fieldAnchor === 'reaction-trigger-advanced' ||
      deepLink.fieldAnchor === 'reaction-session-scope' ||
      deepLink.fieldAnchor === 'reaction-multi-bot-direction'
    ) {
      setReactionAdvOpen(true);
    }
  }, [deepLink]);

  const scrollToField = useCallback((fieldAnchor: string) => {
    window.requestAnimationFrame(() => {
      const el = document.querySelector(`[data-settings-field="${fieldAnchor}"]`);
      if (el instanceof HTMLElement) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });
  }, []);

  const refreshDiagnostics = async () => {
    if (refreshFeedbackTimer.current !== null) window.clearTimeout(refreshFeedbackTimer.current);
    setRefreshState('refreshing');
    try {
      const result = await reactionDiagnostics.refetch();
      setRefreshState(result.isError ? 'failed' : 'done');
    } catch {
      setRefreshState('failed');
    }
    refreshFeedbackTimer.current = window.setTimeout(() => {
      refreshFeedbackTimer.current = null;
      setRefreshState('idle');
    }, 2_000);
  };

  const invalidateAll = useCallback(() => {
    void qc.invalidateQueries({ queryKey: ['lark-avatar-config'] });
    void qc.invalidateQueries({ queryKey: ['lark-avatar-status'] });
    void qc.invalidateQueries({ queryKey: ['lark-avatar-reaction-diagnostics'] });
    void qc.invalidateQueries({ queryKey: ['lark-config'] });
  }, [qc]);

  const saveConfig = useMutation({
    mutationFn: () =>
      api.saveLarkAvatarConfig(
        buildLarkReactionTriggerSavePayload({
          reactionTriggerEnabled,
          reactionTriggerEmojis,
          reactionTriggerRoute,
          reactionTriggerIgnoreBots,
          reactionTriggerBotAppIds,
          reactionTriggerTargetScope,
          reactionTriggerDirected,
          reactionTriggerMultiBotMode,
          reactionSessionScope,
          reactionReplyEnabled,
          reactionReplyMode
        })
      ),
    onSuccess: saved => {
      forceNextHydrateRef.current = true;
      qc.setQueryData(['lark-avatar-config'], saved);
      hydrateFromConfig(saved);
      setSavedNotice(L('表情触发策略已保存并生效', 'Emoji trigger policy saved and active'));
      invalidateAll();
    }
  });

  const resumeAvatarListening = useMutation({
    mutationFn: () => api.setLarkAvatarListening(true),
    onSuccess: () => {
      setSavedNotice(L('已恢复事件接收监听', 'Listener resumed'));
      invalidateAll();
    }
  });

  const handleSaveForGuard = useCallback(async () => {
    try {
      await saveConfig.mutateAsync();
      return true;
    } catch {
      return false;
    }
  }, [saveConfig]);

  const handleDiscard = useCallback(() => {
    hydrateFromConfig(avatarConfig.data);
    setSavedNotice(undefined);
  }, [avatarConfig.data, hydrateFromConfig]);

  useSettingsDirtyGuard('lark-reaction-trigger', {
    dirty,
    saving: saveConfig.isPending,
    label: L('飞书机器人 · 表情触发', 'Lark Bots · Emoji Trigger'),
    onSave: handleSaveForGuard,
    onDiscard: handleDiscard
  });

  const larkBots = larkConfig?.bots ?? [];
  const enabledLarkBots = larkBots.filter(b => b.listening);
  const onlineLarkBots = enabledLarkBots.filter(b => b.activeListening);
  const diagSource = reactionDiagnostics.data?.source;
  const boundReactionBots =
    reactionTriggerBotAppIds.length > 0
      ? larkBots.filter(b => reactionTriggerBotAppIds.includes(b.appId))
      : enabledLarkBots;
  const boundMissingIds = reactionTriggerBotAppIds.filter(id => !larkBots.some(b => b.appId === id));
  const boundActiveBots = boundReactionBots.filter(b => b.listening && b.reactionResponseEnabled !== false);
  const firstReactionOffBot = boundReactionBots.find(b => b.listening && b.reactionResponseEnabled === false);
  const firstOfflineBoundBot = boundReactionBots.find(b => !b.listening);

  const reactionBotMissing =
    reactionTriggerEnabled &&
    (diagSource
      ? !diagSource.botConfigured ||
        diagSource.botEnabled === 0 ||
        diagSource.listenerDisabled ||
        (reactionTriggerBotAppIds.length > 0 && boundActiveBots.length === 0)
      : !larkConfigPending &&
        (enabledLarkBots.length === 0 || (reactionTriggerBotAppIds.length > 0 && boundActiveBots.length === 0)));

  const reactionUnboundMultiBot =
    reactionTriggerEnabled &&
    reactionTriggerBotAppIds.length === 0 &&
    enabledLarkBots.filter(b => b.reactionResponseEnabled !== false).length > 1;

  const avatarListeningPaused = Boolean(reactionTriggerEnabled && avatarConfig.data?.config.listening === false);

  const hasMainSession = Boolean(companion.adopted && companion.mainSession);
  const mainSessionMissing = reactionTriggerEnabled && reactionTriggerRoute === 'main' && !hasMainSession;

  const triggerAdoptMain = useCallback(() => {
    if (onAdopt) {
      onAdopt();
    } else if (inSettingsCenter) {
      navigateDeep({ category: 'automation', section: 'assistant', fieldAnchor: 'assistant-main-session' });
    }
  }, [onAdopt, inSettingsCenter, navigateDeep]);

  const openFixBot = useCallback(() => {
    if (firstReactionOffBot) {
      onOpenBot(firstReactionOffBot.appId, 1, { openDisplay: true });
      return;
    }
    if (firstOfflineBoundBot) {
      onOpenBot(firstOfflineBoundBot.appId, 1);
      return;
    }
    const firstBot = larkBots[0];
    onOpenBot(firstBot ? firstBot.appId : '', 1);
  }, [firstReactionOffBot, firstOfflineBoundBot, larkBots, onOpenBot]);

  const toggleBoundReactionBot = (targetAppId: string) => {
    setSavedNotice(undefined);
    setReactionTriggerBotAppIds(prev =>
      prev.includes(targetAppId) ? prev.filter(id => id !== targetAppId) : [...prev, targetAppId]
    );
  };

  const reactionRouteOptions = useMemo(() => getLarkAvatarReactionRouteOptions(locale), [locale]);
  const reactionTargetScopeOptions = useMemo(() => getLarkAvatarReactionTargetScopeOptions(locale), [locale]);
  const reactionMultiBotOptions = useMemo(() => getLarkAvatarReactionMultiBotOptions(locale), [locale]);
  const reactionSessionScopeOptions = useMemo(() => getLarkAvatarReactionSessionScopeOptions(locale), [locale]);

  const reactionAdvCustomized =
    (reactionTriggerRoute !== 'main' ? 1 : 0) +
    (!reactionTriggerIgnoreBots ? 1 : 0) +
    (reactionTriggerTargetScope !== DEFAULT_LARK_AVATAR_REACTION_TARGET_SCOPE ? 1 : 0) +
    (!reactionTriggerDirected ? 1 : 0) +
    (reactionTriggerMultiBotMode !== DEFAULT_LARK_AVATAR_REACTION_MULTI_BOT_MODE ? 1 : 0) +
    (reactionSessionScope !== DEFAULT_LARK_AVATAR_REACTION_SESSION_SCOPE ? 1 : 0);

  const pipelineSteps = useMemo(
    () => [
      {
        id: 'receive',
        role: 'receive' as const,
        label: L('谁来收', 'Listener Bot'),
        value: !reactionTriggerEnabled
          ? L('表情触发未开启', 'Trigger Off')
          : reactionBotMissing
            ? L('缺少在线 Bot', 'No Active Bot')
            : reactionTriggerBotAppIds.length > 0
              ? boundActiveBots.map(b => b.name || b.appId).join(' / ') || reactionTriggerBotAppIds.join(', ')
              : L(
                  `自动监听 ${onlineLarkBots.length || enabledLarkBots.length} 个 Bot`,
                  `Auto · ${onlineLarkBots.length || enabledLarkBots.length} bot(s)`
                ),
        status: (reactionBotMissing
          ? 'blocker'
          : reactionUnboundMultiBot || avatarListeningPaused
            ? 'warn'
            : 'ok') as 'ok' | 'warn' | 'blocker',
        hint: !reactionTriggerEnabled
          ? L('开启下方开关即可通过飞书机器人长连接接收表情', 'Enable below to receive reactions via Lark Bot WebSocket')
          : reactionBotMissing
            ? L('至少需要 1 个在线且开启「表情回应」的机器人 · 点击去配置', 'Need an online bot with Emoji Reactions enabled · Click to fix')
            : avatarListeningPaused
              ? L('检测到分身总监听开关已暂停 · 点击下方恢复', 'Listener paused on Avatar · Resume below')
              : reactionUnboundMultiBot
                ? L('多个 Bot 同时监听 · 建议下方指定单个监听机器人', 'Multiple bots listening · Pin a specific bot below')
                : L('飞书机器人 WS 长连接承接 im.message.reaction.created_v1', 'Lark Bot WS receives im.message.reaction.created_v1'),
        onClick: reactionBotMissing ? openFixBot : () => scrollToField('reaction-trigger-bots')
      },
      {
        id: 'route',
        role: 'route' as const,
        label: L('进哪聊', 'Dispatch Route'),
        value: reactionRouteOptions.find(o => o.value === reactionTriggerRoute)?.label ?? reactionTriggerRoute,
        status: (mainSessionMissing ? 'blocker' : 'ok') as 'ok' | 'blocker',
        hint: mainSessionMissing
          ? L('尚未认领主会话 · 点击立即认领', 'No Main Session adopted · Click to adopt')
          : reactionTriggerRoute === 'main'
            ? L(`汇入主会话（${companion.name}）上下文`, `Routes to Main Session (${companion.name})`)
            : reactionTriggerRoute === 'independent'
              ? L(
                  `独立轮次 · ${reactionSessionScopeOptions.find(o => o.value === reactionSessionScope)?.label ?? reactionSessionScope}`,
                  `Independent · ${reactionSessionScopeOptions.find(o => o.value === reactionSessionScope)?.label ?? reactionSessionScope}`
                )
              : L('发轻量选择卡由你决定去向', 'Sends a lightweight card to choose target'),
        onClick: mainSessionMissing
          ? triggerAdoptMain
          : () => {
              setReactionAdvOpen(true);
              scrollToField('reaction-trigger-advanced');
            }
      },
      {
        id: 'reply',
        role: 'reply' as const,
        label: L('怎么回', 'Reply Back'),
        value: reactionReplyEnabled
          ? reactionReplyMode === 'thread'
            ? L('开话题发回飞书', 'Reply in Thread')
            : L('引用发回飞书', 'Quote Reply')
          : L('仅本地留存', 'Local Only'),
        status: (reactionTriggerEnabled && !reactionReplyEnabled ? 'warn' : 'ok') as 'ok' | 'warn',
        hint:
          reactionTriggerEnabled && !reactionReplyEnabled
            ? L('已开启触发但未发回飞书 · 点击下方开启', 'Trigger on while Reply Back is off · Click to enable')
            : reactionReplyEnabled
              ? L('以抢锁承接的绑定机器人身份静默发回终稿', 'Bound bot quietly posts the final answer back to Lark')
              : L('结果仅保存在 AgentDock 会话，不往飞书发消息', 'Results remain in AgentDock without posting to Lark'),
        onClick: () => scrollToField('reaction-reply-enabled')
      }
    ],
    [
      L,
      reactionTriggerEnabled,
      reactionBotMissing,
      reactionTriggerBotAppIds,
      boundActiveBots,
      onlineLarkBots.length,
      enabledLarkBots.length,
      reactionUnboundMultiBot,
      avatarListeningPaused,
      openFixBot,
      scrollToField,
      reactionRouteOptions,
      reactionTriggerRoute,
      mainSessionMissing,
      companion.name,
      reactionSessionScopeOptions,
      reactionSessionScope,
      triggerAdoptMain,
      reactionReplyEnabled,
      reactionReplyMode
    ]
  );

  const formError = saveConfig.error ?? resumeAvatarListening.error ?? avatarConfig.error;

  return (
    <div data-testid="lark-reaction-trigger-panel" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 sm:px-6 sm:py-5">
        <div className={embedded ? 'mx-auto max-w-3xl space-y-3.5' : 'space-y-3.5'}>
          {avatarConfig.isLoading ? (
            <div className="space-y-2.5">
              <div className="h-11 ui-skeleton rounded-md bg-zinc-100 sm:h-9" />
              <div className="h-24 ui-skeleton rounded-xl bg-zinc-100" />
              <div className="h-24 ui-skeleton rounded-xl bg-zinc-100" />
            </div>
          ) : (
            <>
              {remoteConfigStale && (
                <div
                  role="status"
                  data-testid="lark-reaction-remote-stale-banner"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-blue-200 bg-blue-50/75 px-3.5 py-2.5 text-[12px] text-blue-800"
                >
                  <span>
                    {L(
                      '检测到远端表情触发配置已更新；已保留你当前未保存的编辑。',
                      'Remote emoji trigger settings changed; your unsaved edits were preserved.'
                    )}
                  </span>
                  <button
                    type="button"
                    onClick={() => hydrateFromConfig(avatarConfig.data)}
                    className="inline-flex h-8 items-center gap-1 rounded-lg border border-blue-200 bg-white px-2.5 text-[11.5px] font-medium text-blue-700 hover:bg-blue-50"
                  >
                    <RefreshCw size={11} />
                    <span>{L('重新载入远端配置', 'Reload remote')}</span>
                  </button>
                </div>
              )}

              {/* 实时链路条：谁来收 → 进哪聊 → 怎么回 */}
              <SettingsPipelineStrip
                title={L('表情触发实时链路（全局共享策略 · 点击节点定位或修复）', 'Emoji Trigger Pipeline (Shared Global Policy · Click to inspect or fix)')}
                steps={pipelineSteps}
              />

              {/* 核心策略卡片 */}
              <SettingsCard>
                <SettingsSectionHeader
                  icon={Sparkles}
                  title={L('表情触发任务', 'Reaction Trigger Tasks')}
                  description={L(
                    '在任意飞书消息上贴指定表情即可自动派发 Agent 任务。这是跨机器人共享的全局策略，由下方绑定的飞书机器人长连接接收事件、鉴权与发卡，无需登录个人飞书分身。',
                    'React to any Lark message with the trigger emoji to dispatch an Agent turn. This is one shared policy across bots — bound Lark Bot(s) below receive events, authorize operators, and post cards without needing personal Avatar QR login.'
                  )}
                  badge={
                    <div className="flex flex-wrap items-center gap-1.5">
                      <SettingsStatusPill tone="neutral" size="xs">
                        {L('全局共享策略', 'Shared Policy')}
                      </SettingsStatusPill>
                      <SettingsStatusPill
                        tone={reactionTriggerEnabled ? (reactionBotMissing ? 'error' : 'ok') : 'neutral'}
                        dot
                        size="xs"
                      >
                        {reactionTriggerEnabled
                          ? reactionBotMissing
                            ? L('缺少在线 Bot', 'No Bot WS')
                            : L('已开启', 'Enabled')
                          : L('未开启', 'Off')}
                      </SettingsStatusPill>
                    </div>
                  }
                />

                <div className="space-y-3">
                  {/* 原地依赖告警卡：缺少在线飞书 Bot 或绑定 Bot 不可用 */}
                  {reactionBotMissing && (
                    <div data-testid="lark-reaction-bot-warning">
                      <SettingsEmptyOrErrorCard
                        kind="warning"
                        compact
                        title={
                          boundMissingIds.length > 0 && boundReactionBots.length === 0
                            ? L('绑定的监听机器人已被移除', 'Bound listener bot no longer exists')
                            : firstReactionOffBot
                              ? L('绑定的机器人关闭了「表情回应」', 'Bound bot has Emoji Reactions turned off')
                              : reactionTriggerBotAppIds.length > 0
                                ? L('绑定的监听机器人尚未开启监听', 'Bound listener bot is offline')
                                : L('缺少已启用的飞书机器人长连接', 'No enabled Lark Bot WebSocket listener')
                        }
                        description={L(
                          '表情事件（im.message.reaction.created_v1）只能由所选飞书机器人长连接接收。请确保至少一个已绑定机器人在线、开启「表情回应」并已加入目标群聊。',
                          'Reaction events (im.message.reaction.created_v1) are delivered exclusively via the selected Lark Bot WebSocket. Ensure at least one bound bot is online, has Emoji Reactions enabled, and is in the target chat.'
                        )}
                        actionLabel={
                          larkBots.length === 0
                            ? L('去添加飞书机器人', 'Add Lark Bot')
                            : firstReactionOffBot
                              ? L('去开启表情回应', 'Enable Emoji Reactions')
                              : L('前往配置飞书机器人', 'Configure Lark Bot')
                        }
                        onAction={openFixBot}
                      />
                    </div>
                  )}

                  {avatarListeningPaused && (
                    <div data-testid="lark-reaction-listening-paused-warning">
                      <SettingsEmptyOrErrorCard
                        kind="warning"
                        compact
                        title={L('事件接收处于暂停状态', 'Reaction Dispatch Is Paused')}
                        description={L(
                          '你之前在 AI 飞书分身中暂停了监听开关，表情触发也会一并暂停；点击右侧可立即恢复。',
                          'Listening was previously paused in Lark Avatar, which also pauses reaction trigger dispatch. Resume it below.'
                        )}
                        actionLabel={
                          resumeAvatarListening.isPending ? L('恢复中…', 'Resuming…') : L('立即恢复监听', 'Resume Listener')
                        }
                        onAction={() => resumeAvatarListening.mutate()}
                      />
                    </div>
                  )}

                  {/* 1. 启用总开关 */}
                  <div className="rounded-xl border border-zinc-200 px-3.5 py-3" data-settings-field="reaction-trigger-enabled">
                    <div className="flex items-center justify-between gap-4">
                      <div className="min-w-0 flex-1">
                        <p className="text-[13px] font-medium text-zinc-900">{L('启用表情触发', 'Enable Reaction Trigger')}</p>
                        <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">
                          {L(
                            '关闭时不因贴表情开轮次；与单个机器人第 1 步中的「表情确认 (#76)」（仅作用于 Bot 自身消息/确认卡）相互独立。',
                            'Starts a new Agent turn when reacting with the trigger emoji; separate from each bot\'s Step 1 Emoji Confirmation (bot messages/cards only).'
                          )}
                        </p>
                      </div>
                      <Switch
                        size="small"
                        className="shrink-0"
                        aria-label={L('启用表情触发', 'Enable Reaction Trigger')}
                        checked={reactionTriggerEnabled}
                        onChange={checked => {
                          setSavedNotice(undefined);
                          setReactionTriggerEnabled(checked);
                          if (checked && reactionTriggerEmojis.length === 0) {
                            setReactionTriggerEmojis([DEFAULT_LARK_AVATAR_REACTION_TRIGGER_EMOJI]);
                          }
                        }}
                      />
                    </div>
                  </div>

                  {/* 2. 显式绑定负责监听表情事件的本机飞书机器人 */}
                  <div className="rounded-xl border border-zinc-200 px-3.5 py-3" data-settings-field="reaction-trigger-bots">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <p className="text-[13px] font-medium text-zinc-900">{L('绑定监听机器人', 'Bound Listener Bot')}</p>
                        <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">
                          {L(
                            '表情触发通过所选飞书机器人接收事件，仅在所选机器人已加入的群聊中生效。指定单个机器人可彻底消除多机器人随机抢锁与身份漂移。',
                            'Reaction triggers receive events through the selected Lark Bot(s) and only fire in chats they have joined. Pinning one bot eliminates multi-bot lock races and identity drift.'
                          )}
                        </p>
                      </div>
                      {reactionTriggerBotAppIds.length > 0 && (
                        <button
                          type="button"
                          data-testid="lark-reaction-bots-reset-auto"
                          onClick={() => {
                            setSavedNotice(undefined);
                            setReactionTriggerBotAppIds([]);
                          }}
                          className="inline-flex min-h-[44px] shrink-0 items-center rounded-lg border border-zinc-200 bg-white px-2.5 text-[11.5px] font-medium text-zinc-600 hover:bg-zinc-50 sm:min-h-0 sm:h-7 sm:text-[11px]"
                        >
                          {L('恢复自动全部', 'Reset to Auto All')}
                        </button>
                      )}
                    </div>

                    {larkBots.length === 0 ? (
                      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-zinc-200 bg-zinc-50/70 px-3 py-2 text-[11.5px] text-zinc-500">
                        <span>{L('尚未配置本机飞书机器人。', 'No local Lark Bot configured yet.')}</span>
                        <button
                          type="button"
                          onClick={() => onOpenBot('', 1)}
                          className="inline-flex min-h-[44px] items-center gap-0.5 font-medium text-accent hover:underline sm:min-h-0"
                        >
                          <span>{L('去添加飞书机器人', 'Add Lark Bot')}</span>
                          <ChevronRight size={12} />
                        </button>
                      </div>
                    ) : (
                      <div className="mt-2.5 overflow-hidden rounded-xl border border-zinc-200 divide-y divide-zinc-100 bg-white">
                        {larkBots.map(bot => {
                          const selected = reactionTriggerBotAppIds.includes(bot.appId);
                          const coverage = diagSource?.bots?.find(item => item.appId === bot.appId);
                          const statusLabel = !bot.listening
                            ? L('未开启监听', 'Listener off')
                            : bot.reactionResponseEnabled === false
                              ? L('表情回应已关', 'Reactions off')
                              : bot.activeListening
                                ? L('监听中', 'Listening')
                                : L('连接中', 'Connecting');
                          const chatCountLabel =
                            typeof coverage?.chatCount === 'number'
                              ? L(` · 已入 ${coverage.chatCount} 群`, ` · ${coverage.chatCount} chat(s)`)
                              : '';
                          const needsBotFix = !bot.listening || bot.reactionResponseEnabled === false;
                          return (
                            <div
                              key={bot.appId}
                              className={`flex min-h-[44px] items-center justify-between gap-2 px-3 py-2 transition-colors ${selected ? 'bg-accent/5' : 'hover:bg-zinc-50'}`}
                            >
                              <button
                                type="button"
                                data-testid={`lark-reaction-bot-option-${bot.appId}`}
                                aria-pressed={selected}
                                onClick={() => toggleBoundReactionBot(bot.appId)}
                                className="flex min-h-[36px] min-w-0 flex-1 items-center gap-2.5 text-left"
                              >
                                <span
                                  className={`grid h-4 w-4 shrink-0 place-items-center rounded border ${
                                    selected ? 'border-accent bg-accent text-accent-fg' : 'border-zinc-300 bg-white'
                                  }`}
                                >
                                  {selected && <Check size={11} />}
                                </span>
                                <div className="min-w-0 flex-1">
                                  <div className="truncate text-[12.5px] font-medium text-zinc-900">
                                    {bot.name || bot.appId}
                                  </div>
                                  <div className="truncate font-mono text-[10.5px] text-zinc-400">{bot.appId}</div>
                                </div>
                              </button>
                              <div className="flex shrink-0 items-center gap-2">
                                <span
                                  className={`text-[11px] ${
                                    needsBotFix
                                      ? 'text-amber-700'
                                      : bot.activeListening
                                        ? 'text-emerald-700'
                                        : 'text-zinc-500'
                                  }`}
                                >
                                  {statusLabel}
                                  {chatCountLabel}
                                </span>
                                {needsBotFix && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      onOpenBot(bot.appId, 1, {
                                        openDisplay: bot.listening && bot.reactionResponseEnabled === false
                                      })
                                    }
                                    className="inline-flex h-7 shrink-0 items-center gap-0.5 rounded-md border border-amber-200 bg-amber-50/70 px-2 text-[11px] font-medium text-amber-800 hover:bg-amber-100/70"
                                  >
                                    <span>{L('去配置', 'Fix')}</span>
                                    <ChevronRight size={11} />
                                  </button>
                                )}
                              </div>
                            </div>
                          );
                        })}
                        {boundMissingIds.map(missingId => (
                          <div
                            key={missingId}
                            className="flex min-h-[44px] items-center justify-between gap-3 bg-amber-50/50 px-3 py-2 text-[12px]"
                          >
                            <span className="truncate font-mono text-amber-900">
                              {missingId} · {L('已移除', 'Removed')}
                            </span>
                            <button
                              type="button"
                              onClick={() => toggleBoundReactionBot(missingId)}
                              className="inline-flex min-h-[44px] shrink-0 items-center text-[11.5px] font-medium text-amber-800 hover:underline sm:min-h-0"
                            >
                              {L('解除绑定', 'Unbind')}
                            </button>
                          </div>
                        ))}
                      </div>
                    )}

                    {reactionTriggerBotAppIds.length === 0 && larkBots.length > 0 && (
                      <p
                        className={`mt-2 text-[11px] leading-4 ${
                          reactionUnboundMultiBot
                            ? 'rounded-lg border border-amber-200/80 bg-amber-50/70 px-2.5 py-1.5 text-amber-800'
                            : 'text-zinc-500'
                        }`}
                      >
                        {reactionUnboundMultiBot
                          ? L(
                              `当前未指定绑定（自动监听全部 ${enabledLarkBots.length} 个在线机器人）。建议勾选指定单个机器人；如需同时监听多个机器人，请在下方高级区确认多机器人定向与仲裁策略。`,
                              `Auto-listening on all ${enabledLarkBots.length} active bots. Bind a specific bot for deterministic behavior, or tune multi-bot direction & arbitration below.`
                            )
                          : L(
                              '当前未勾选具体机器人，默认兼容旧行为：自动接收全部已启用机器人的表情事件。',
                              'No specific bot pinned: automatically receives reaction events from all enabled local bots.'
                            )}
                      </p>
                    )}
                  </div>

                  {/* 3. 目标触发表情（支持多选，#148） */}
                  <ReactionTriggerEmojiCard
                    values={reactionTriggerEmojis}
                    onChange={values => {
                      setSavedNotice(undefined);
                      setReactionTriggerEmojis(values);
                    }}
                    enabled={reactionTriggerEnabled}
                  />

                  {/* 4. 回复发回飞书 */}
                  <div className="rounded-xl border border-zinc-200 px-3.5 py-3" data-settings-field="reaction-reply-enabled">
                    <div className="flex items-center justify-between gap-4">
                      <div className="min-w-0 flex-1">
                        <p className="text-[13px] font-medium text-zinc-900">
                          {L('将表情触发结果发回飞书', 'Reply Back to Lark')}
                        </p>
                        <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">
                          {L(
                            '本轮完成后将 Agent 最终回答由绑定机器人静默发回原消息（不含思考与工具过程）。关闭时结果只留在 AgentDock 本地。',
                            'Quietly posts the final answer back to the reacted message via the bound bot when done. Off = keep results in AgentDock only.'
                          )}
                        </p>
                      </div>
                      <Switch
                        size="small"
                        className="shrink-0"
                        aria-label={L('回复发回飞书', 'Reply Back to Lark')}
                        checked={reactionReplyEnabled}
                        onChange={checked => {
                          setSavedNotice(undefined);
                          setReactionReplyEnabled(checked);
                        }}
                      />
                    </div>
                    {reactionTriggerEnabled && !reactionReplyEnabled && (
                      <p className="mt-2 rounded-lg border border-amber-200/80 bg-amber-50/70 px-2.5 py-1.5 text-[11px] leading-4 text-amber-800">
                        {L(
                          '提示：已开启表情触发，但「发回飞书」当前关闭——触发后的回答只会保存在本地 AgentDock，不会自动回复到飞书群。',
                          'Note: Reaction trigger is on while Reply Back to Lark is off — results will only appear locally in AgentDock.'
                        )}
                      </p>
                    )}
                    {reactionReplyEnabled && (
                      <div className="mt-3 border-t border-zinc-100 pt-3">
                        <p className="mb-1.5 text-[12px] font-medium text-zinc-800">{L('发回方式', 'Reply Placement')}</p>
                        <ReactionSegmented<'reply' | 'thread'>
                          ariaLabel={L('回复方式', 'Reply mode')}
                          value={reactionReplyMode}
                          onChange={value => {
                            setSavedNotice(undefined);
                            setReactionReplyMode(value);
                          }}
                          options={[
                            { value: 'reply', label: L('引用回复', 'Quote reply') },
                            { value: 'thread', label: L('开话题', 'Thread') }
                          ]}
                        />
                        <p className="mt-1 text-[10.5px] leading-4 text-zinc-400">
                          {L(
                            '引用回复：引用原消息回复（若原消息在话题内则留在原话题）；开话题：以原消息为根开启新话题。',
                            'Quote reply stays in the original thread if any; Thread opens a new thread rooted at the original message.'
                          )}
                        </p>
                      </div>
                    )}
                  </div>
                </div>
              </SettingsCard>

              {/* 折叠高级区：路由、多机器人定向、会话复用粒度与实时诊断 */}
              <SettingsDisclosureSection
                groupId="reaction-trigger-advanced"
                icon={CircleAlert}
                title={L('表情触发路由、多机器人定向与实时诊断', 'Reaction Routing, Multi-Bot Direction & Diagnostics')}
                description={L(
                  '设置派发路由与独立会话复用粒度，配置多机器人隐式定向与仲裁策略，查看群覆盖与逐应用诊断。',
                  'Configure routing, independent session reuse scope, multi-bot direction/arbitration, group coverage & per-app diagnostics.'
                )}
                open={reactionAdvOpen}
                onOpenChange={setReactionAdvOpen}
                customizedCount={reactionAdvCustomized}
                summaryChips={[
                  reactionRouteOptions.find(o => o.value === reactionTriggerRoute)?.label ?? reactionTriggerRoute,
                  ...(reactionTriggerRoute !== 'main'
                    ? [reactionSessionScopeOptions.find(o => o.value === reactionSessionScope)?.label ?? reactionSessionScope]
                    : []),
                  reactionTriggerTargetScope === 'own_bot_messages'
                    ? L('仅本机器人消息', 'Own bot messages')
                    : reactionTriggerDirected
                      ? L('多机隐式定向', 'Implicit direction')
                      : L('全部消息', 'All messages')
                ]}
              >
                <div className="space-y-3" data-settings-field="reaction-trigger-advanced">
                  <div className="rounded-xl border border-zinc-200 px-3.5 py-3">
                    <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                      <div className="min-w-0">
                        <p className="text-[13px] font-medium text-zinc-900">
                          {L('表情触发默认路由', 'Reaction Default Route')}
                        </p>
                        <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">
                          {L(
                            '主会话：派活到主会话；独立轮次：按下方粒度复用或新建会话；先询问：卡片确认。',
                            'Main: dispatch to main session; Independent: reuse or isolate by scope below; Ask first: confirm card.'
                          )}
                        </p>
                      </div>
                      <div className="w-full shrink-0 sm:w-[260px]">
                        <ReactionSegmented<LarkAvatarReactionRoute>
                          ariaLabel={L('表情触发默认路由', 'Reaction trigger default route')}
                          value={reactionTriggerRoute}
                          onChange={value => {
                            setSavedNotice(undefined);
                            setReactionTriggerRoute(value);
                          }}
                          options={reactionRouteOptions}
                        />
                      </div>
                    </div>

                    {reactionTriggerRoute !== 'main' && (
                      <div className="mt-3 border-t border-zinc-100 pt-3" data-settings-field="reaction-session-scope">
                        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                          <div className="min-w-0">
                            <p className="text-[12.5px] font-medium text-zinc-900">
                              {L('独立会话复用粒度', 'Independent Session Scope')}
                            </p>
                            <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">
                              {reactionSessionScope === 'chat'
                                ? L(
                                    '同群共用一个表情触发会话（推荐默认），连续对不同消息贴表情也能保持上下文连贯。',
                                    'Shares one reaction session per chat (default) so consecutive reactions keep context.'
                                  )
                                : reactionSessionScope === 'thread'
                                  ? L(
                                      '话题内消息按话题复用，群主消息流按群复用。',
                                      'Reuses per thread inside threads, and per chat in the main chat stream.'
                                    )
                                  : L(
                                      '兼容旧行为：每条消息单独新建一个独立会话。',
                                      'Legacy behavior: creates a separate session for every reacted message.'
                                    )}
                            </p>
                          </div>
                          <div className="w-full shrink-0 sm:w-[280px]">
                            <ReactionSegmented<LarkAvatarReactionSessionScope>
                              ariaLabel={L('独立会话复用粒度', 'Independent Session Scope')}
                              value={reactionSessionScope}
                              onChange={value => {
                                setSavedNotice(undefined);
                                setReactionSessionScope(value);
                              }}
                              options={reactionSessionScopeOptions}
                            />
                          </div>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* 多机器人目标消息定向与仲裁 */}
                  <div
                    className="space-y-3 rounded-xl border border-zinc-200 px-3.5 py-3"
                    data-settings-field="reaction-multi-bot-direction"
                  >
                    <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                      <div className="min-w-0">
                        <p className="text-[13px] font-medium text-zinc-900">
                          {L('目标消息范围', 'Target Message Scope')}
                        </p>
                        <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">
                          {reactionTriggerTargetScope === 'own_bot_messages'
                            ? L(
                                '仅当被贴表情的消息由本机器人自己发出时触发，忽略人类成员和其他机器人的消息。',
                                "Triggers only on messages sent by the bound bot itself; ignores human and other bots' messages."
                              )
                            : L(
                                '支持对人类消息和本机器人消息贴表情触发（默认）。',
                                "Triggers on human messages and the bot's own messages (default)."
                              )}
                        </p>
                      </div>
                      <div className="w-full shrink-0 sm:w-[260px]">
                        <ReactionSegmented<LarkAvatarReactionTargetScope>
                          ariaLabel={L('目标消息范围', 'Target Message Scope')}
                          value={reactionTriggerTargetScope}
                          onChange={value => {
                            setSavedNotice(undefined);
                            setReactionTriggerTargetScope(value);
                          }}
                          options={reactionTargetScopeOptions}
                        />
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-4 border-t border-zinc-100 pt-3">
                      <div className="min-w-0 flex-1">
                        <p className="text-[12.5px] font-medium text-zinc-900">
                          {L('多机器人隐式定向（推荐）', 'Implicit Bot Direction (Recommended)')}
                        </p>
                        <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">
                          {L(
                            '被贴表情的消息由某个机器人发出时，仅对应发送方机器人响应，其余机器人按 target_not_self 忽略，避免多机器人群重复抢答。',
                            'When reacting to a bot-authored message, only that sending bot responds; others ignore as target_not_self.'
                          )}
                        </p>
                      </div>
                      <Switch
                        size="small"
                        className="shrink-0"
                        aria-label={L('多机器人隐式定向', 'Implicit Bot Direction')}
                        checked={reactionTriggerDirected}
                        onChange={checked => {
                          setSavedNotice(undefined);
                          setReactionTriggerDirected(checked);
                        }}
                      />
                    </div>

                    {reactionTriggerBotAppIds.length !== 1 && (
                      <div className="flex flex-col gap-2.5 border-t border-zinc-100 pt-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                        <div className="min-w-0">
                          <p className="text-[12.5px] font-medium text-zinc-900">
                            {L('同群多机器人仲裁', 'Same-Daemon Multi-Bot Arbitration')}
                          </p>
                          <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">
                            {reactionTriggerMultiBotMode === 'ask'
                              ? L(
                                  '当本机多个机器人都在同一群且同时命中一条人类消息时，发一张轻量选择卡让你指定由哪个机器人处理。',
                                  'When multiple local bots match a human message in the same chat, sends one lightweight card to pick which bot runs.'
                                )
                              : L(
                                  '同群多机器人同时命中时，按绑定顺序/配置优先级由首位机器人自动承接，其余机器人忽略。',
                                  'Highest-priority bot handles the turn deterministically; other bots skip.'
                                )}
                          </p>
                        </div>
                        <div className="w-full shrink-0 sm:w-[260px]">
                          <ReactionSegmented<LarkAvatarReactionMultiBotMode>
                            ariaLabel={L('同群多机器人仲裁', 'Same-Daemon Multi-Bot Arbitration')}
                            value={reactionTriggerMultiBotMode}
                            onChange={value => {
                              setSavedNotice(undefined);
                              setReactionTriggerMultiBotMode(value);
                            }}
                            options={reactionMultiBotOptions}
                          />
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="rounded-xl border border-zinc-200 px-3.5 py-3">
                    <div className="flex items-center justify-between gap-4">
                      <div className="min-w-0 flex-1">
                        <p className="text-[13px] font-medium text-zinc-900">
                          {L('忽略机器人添加的表情', 'Ignore Bot Reactions')}
                        </p>
                        <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">
                          {L(
                            '其他机器人/应用加的表情不触发；系统自身添加的反馈表情始终排除。',
                            'Ignores reactions added by bots or apps; system feedback reactions are always excluded.'
                          )}
                        </p>
                      </div>
                      <Switch
                        size="small"
                        className="shrink-0"
                        aria-label={L('忽略机器人添加的表情', 'Ignore Bot Reactions')}
                        checked={reactionTriggerIgnoreBots}
                        onChange={checked => {
                          setSavedNotice(undefined);
                          setReactionTriggerIgnoreBots(checked);
                        }}
                      />
                    </div>
                  </div>

                  {/* 实时排障卡片 */}
                  <div className="rounded-xl border border-zinc-200 bg-zinc-50/40 p-3.5">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <h4 className="text-[13px] font-semibold text-zinc-900">
                          {L('表情触发实时诊断', 'Reaction Trigger Diagnostics')}
                        </h4>
                        <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">
                          {L(
                            '查看事件通道、群覆盖与最近触发账本；异常项提供一键直达修复。',
                            'Inspect event channel, chat coverage, and recent triggers with one-click remediation.'
                          )}
                        </p>
                      </div>
                      <HoverTooltip
                        content={
                          refreshState === 'failed'
                            ? L(
                                `刷新失败：${errorText(reactionDiagnostics.error) || '请稍后重试'}`,
                                `Refresh failed: ${errorText(reactionDiagnostics.error) || 'Please try again'}`
                              )
                            : reactionDiagnostics.dataUpdatedAt
                              ? L(
                                  `上次更新 ${fullTime(new Date(reactionDiagnostics.dataUpdatedAt).toISOString())}`,
                                  `Updated ${fullTime(new Date(reactionDiagnostics.dataUpdatedAt).toISOString())}`
                                )
                              : L('刷新排障数据', 'Refresh diagnostics')
                        }
                      >
                        <button
                          type="button"
                          data-testid="lark-refresh-diagnostics-btn"
                          onClick={() => void refreshDiagnostics()}
                          disabled={refreshState === 'refreshing'}
                          className={`inline-flex h-10 min-w-[88px] shrink-0 items-center justify-center gap-1.5 rounded-xl border border-zinc-200 bg-white px-3 text-[12px] transition-colors disabled:opacity-40 sm:h-8 sm:min-w-[84px] sm:rounded-lg sm:px-2.5 sm:text-[11px] ${
                            refreshState === 'failed'
                              ? 'text-red-600 hover:bg-red-50'
                              : 'text-zinc-600 hover:bg-zinc-50'
                          }`}
                        >
                          <RefreshCw size={12} className={refreshState === 'refreshing' ? 'animate-spin' : ''} />
                          <span>
                            {refreshState === 'refreshing'
                              ? L('刷新中', 'Refreshing')
                              : refreshState === 'failed'
                                ? L('刷新失败', 'Refresh failed')
                                : refreshState === 'done'
                                  ? L('已刷新', 'Refreshed')
                                  : L('刷新', 'Refresh')}
                          </span>
                        </button>
                      </HoverTooltip>
                    </div>

                    {reactionDiagnostics.isError && (
                      <p className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-[10.5px] leading-4 text-red-700">
                        {L('排障数据读取失败：', 'Diagnostics failed: ')}
                        {errorText(reactionDiagnostics.error) || L('请稍后重试', 'Please try again')}
                      </p>
                    )}

                    <div className="mt-3 space-y-2">
                      {(() => {
                        const rawSource = reactionDiagnostics.data?.source;
                        const source = reactionSourceStatus(rawSource, locale);
                        const tone = source.tone ?? (source.ok ? 'ok' : 'warn');
                        const canFixBot = Boolean(
                          rawSource &&
                            (!rawSource.botConfigured ||
                              rawSource.botEnabled === 0 ||
                              !rawSource.listenerActive ||
                              rawSource.bindingState === 'bound_offline' ||
                              rawSource.bindingState === 'bound_reaction_disabled') &&
                            !rawSource.listenerDisabled
                        );
                        return (
                          <div
                            className={`rounded-xl border px-3.5 py-2.5 ${
                              tone === 'ok'
                                ? 'border-emerald-200 bg-emerald-50/50'
                                : tone === 'error'
                                  ? 'border-red-200 bg-red-50/50'
                                  : 'border-amber-200 bg-amber-50/50'
                            }`}
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span
                                className={`text-[11.5px] font-medium ${
                                  tone === 'ok'
                                    ? 'text-emerald-800'
                                    : tone === 'error'
                                      ? 'text-red-800'
                                      : 'text-amber-800'
                                }`}
                              >
                                {source.label}
                              </span>
                              <div className="flex items-center gap-1.5">
                                <span
                                  className={`rounded-full px-2 py-0.5 text-[10px] ${
                                    tone === 'ok'
                                      ? 'bg-emerald-100 text-emerald-700'
                                      : tone === 'error'
                                        ? 'bg-red-100 text-red-700'
                                        : 'bg-amber-100 text-amber-700'
                                  }`}
                                >
                                  {L('事件通道', 'Event Channel')}
                                </span>
                                {canFixBot && (
                                  <button
                                    type="button"
                                    data-testid="diag-fix-lark-bot-btn"
                                    onClick={openFixBot}
                                    className="inline-flex min-h-[44px] items-center gap-0.5 rounded-md border border-amber-300 bg-white px-2.5 text-[11px] font-semibold text-amber-900 hover:bg-amber-50 sm:min-h-0 sm:h-6 sm:px-2 sm:text-[10.5px]"
                                  >
                                    <span>{L('去配置机器人', 'Configure Bot')}</span>
                                    <ChevronRight size={11} />
                                  </button>
                                )}
                              </div>
                            </div>
                            <p
                              className={`mt-1 break-all text-[10.5px] leading-4 ${
                                tone === 'ok'
                                  ? 'text-emerald-700/80'
                                  : tone === 'error'
                                    ? 'text-red-700'
                                    : 'text-amber-700'
                              }`}
                            >
                              {source.detail}
                            </p>
                            {(rawSource?.bots?.length ?? 0) > 0 && (
                              <div className="mt-2 space-y-1 border-t border-zinc-200/70 pt-2" data-testid="diag-bot-coverage-list">
                                {rawSource!.bots!.map(bot => (
                                  <div
                                    key={bot.appId}
                                    className="flex flex-wrap items-center justify-between gap-1.5 text-[10.5px] leading-4 text-zinc-700"
                                  >
                                    <span className="truncate font-medium">
                                      {bot.bound ? '● ' : '○ '}
                                      {bot.name || bot.appId}
                                      <span className="ml-1 font-mono text-[10px] font-normal text-zinc-400">
                                        ({bot.appId})
                                      </span>
                                    </span>
                                    <span className="text-zinc-500">
                                      {bot.activeListening
                                        ? L('在线', 'Online')
                                        : bot.listening
                                          ? L('连接中', 'Connecting')
                                          : L('未监听', 'Off')}
                                      {bot.reactionResponseEnabled === false ? L(' · 表情回应关', ' · Reactions off') : ''}
                                      {typeof bot.chatCount === 'number'
                                        ? L(` · 覆盖 ${bot.chatCount} 群`, ` · ${bot.chatCount} chat(s)`)
                                        : bot.chatListError
                                          ? L(' · 群列表受限', ' · Chat list unavailable')
                                          : ''}
                                    </span>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        );
                      })()}

                      <div className="rounded-xl border border-zinc-200/80 bg-white px-3.5 py-2 text-[10.5px] leading-4 text-zinc-500">
                        {L(
                          '语义边界：此处为全局「表情触发任务」（对任意消息贴表情拉起新轮次）；若仅对某机器人消息/确认卡贴 👍/👎 快捷确认，属该机器人 › 第 1 步 › 表情确认；个人分身收到消息自动贴表情属「AI 飞书分身 › 随机表情已读回执」。',
                          'Boundary: Global Emoji Trigger starts a new turn on any message; quick 👍/👎 confirmation on a bot\'s own messages/cards lives under each bot\'s Step 1 Emoji Confirmation; automatic read-receipt reactions live under Lark Avatar › Random Emoji Ack.'
                        )}
                      </div>

                      {mainSessionMissing && (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50/60 px-3.5 py-2.5">
                          <div className="min-w-0 flex-1">
                            <div className="text-[11.5px] font-medium text-amber-900">
                              {L('主会话未就绪', 'Main Session Not Ready')}
                            </div>
                            <p className="mt-0.5 text-[10.5px] leading-4 text-amber-800">
                              {L(
                                '路由已指向主会话，但当前尚未认领主会话。',
                                'Routing points to Main Session, but no main session is adopted yet.'
                              )}
                            </p>
                          </div>
                          <button
                            type="button"
                            data-testid="diag-fix-adopt-main-btn"
                            onClick={triggerAdoptMain}
                            className="inline-flex h-7 shrink-0 items-center gap-0.5 rounded-md border border-amber-300 bg-white px-2.5 text-[11px] font-semibold text-amber-900 hover:bg-amber-50"
                          >
                            <span>{L('去认领主会话', 'Adopt Main Session')}</span>
                            <ChevronRight size={11} />
                          </button>
                        </div>
                      )}

                      {reactionDiagnostics.data?.lastEvent ? (
                        (() => {
                          const event = reactionDiagnostics.data.lastEvent;
                          const isNoMain = event.outcome === 'failed:no_main_session';
                          const isDisabled = event.outcome === 'ignored:disabled';
                          const isPaused = event.outcome === 'ignored:listening_paused';
                          return (
                            <div className="rounded-xl border border-zinc-200 bg-white px-3.5 py-3">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="text-[12px] font-medium text-zinc-800">
                                  {reactionOutcomeLabel(event.outcome, locale)}
                                </span>
                                <div className="flex items-center gap-1.5">
                                  {isNoMain && (
                                    <button
                                      type="button"
                                      onClick={triggerAdoptMain}
                                      className="inline-flex h-6 items-center gap-0.5 rounded-md border border-zinc-200 bg-zinc-50 px-2 text-[10.5px] font-medium text-zinc-800 hover:bg-zinc-100"
                                    >
                                      <span>{L('去认领主会话', 'Adopt Main')}</span>
                                      <ChevronRight size={10} />
                                    </button>
                                  )}
                                  {isDisabled && (
                                    <button
                                      type="button"
                                      onClick={() => scrollToField('reaction-trigger-enabled')}
                                      className="inline-flex h-6 items-center gap-0.5 rounded-md border border-zinc-200 bg-zinc-50 px-2 text-[10.5px] font-medium text-zinc-800 hover:bg-zinc-100"
                                    >
                                      <span>{L('定位开关', 'Go to Toggle')}</span>
                                      <ChevronRight size={10} />
                                    </button>
                                  )}
                                  {isPaused && (
                                    <button
                                      type="button"
                                      onClick={() => resumeAvatarListening.mutate()}
                                      className="inline-flex h-6 items-center gap-0.5 rounded-md border border-zinc-200 bg-zinc-50 px-2 text-[10.5px] font-medium text-zinc-800 hover:bg-zinc-100"
                                    >
                                      <Pause size={10} />
                                      <span>{L('恢复监听', 'Resume')}</span>
                                    </button>
                                  )}
                                  <span className="text-[10px] text-zinc-400">{fullTime(event.at)}</span>
                                </div>
                              </div>
                              <p className="mt-1 break-all font-mono text-[10px] leading-4 text-zinc-500">
                                {event.emojiType} · {event.operatorType ?? 'unknown'}/{event.operatorId ?? '?'} ·{' '}
                                {event.messageId}
                                {event.botName || event.appId ? ` · ${event.botName || event.appId}` : ''}
                              </p>
                              {event.detail && (
                                <p className="mt-1 break-words text-[10px] leading-4 text-amber-700">
                                  {L('原因：', 'Reason: ')}
                                  {event.detail}
                                </p>
                              )}
                              {(event.sessionId || event.taskId) && (
                                <p className="mt-1 break-all font-mono text-[10px] leading-4 text-zinc-400">
                                  {event.sessionId ? `session=${event.sessionId}` : ''}{' '}
                                  {event.taskId ? `task=${event.taskId}` : ''}
                                </p>
                              )}
                              {(event.appAttempts?.length ?? 0) > 0 && (
                                <div className="mt-2 space-y-1 border-t border-zinc-100 pt-2" data-testid="diag-app-attempts">
                                  <div className="text-[10px] font-medium text-zinc-500">
                                    {L('各机器人判定明细', 'Per-Bot Evaluation')}
                                  </div>
                                  {event.appAttempts!.map(attempt => (
                                    <div
                                      key={`${attempt.appId}:${attempt.at}`}
                                      className="flex flex-wrap items-center justify-between gap-1 text-[10px] leading-4"
                                    >
                                      <span className="truncate font-mono text-zinc-600">
                                        {attempt.botName ? `${attempt.botName} (${attempt.appId})` : attempt.appId}
                                      </span>
                                      <span className="text-zinc-500">
                                        {reactionOutcomeLabel(attempt.outcome, locale)}
                                      </span>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          );
                        })()
                      ) : (
                        <div className="rounded-xl border border-dashed border-zinc-200 bg-white px-3.5 py-3 text-[11px] leading-5 text-zinc-500">
                          {(reactionDiagnostics.data?.triggers?.length ?? 0) > 0
                            ? L(
                                '本次进程启动后还没有收到新的 reaction 事件；下面是之前持久化的触发账本。',
                                'No new reaction events since startup; showing persisted ledger below.'
                              )
                            : L('还没有收到 reaction 事件。', 'No reaction events received yet.')}{' '}
                          {L(
                            '若已在飞书加过表情：确认绑定机器人已加入该会话、应用已订阅 ',
                            'Verify the bound bot is in the chat, subscribed to '
                          )}
                          <code className="rounded bg-zinc-100 px-1 font-mono text-[10px]">
                            im.message.reaction.created_v1
                          </code>
                          {L('、且已开启长连接监听与「表情回应」。', ', and has listening & Emoji Reactions enabled.')}
                        </div>
                      )}

                      {(reactionDiagnostics.data?.triggers?.length ?? 0) > 0 && (
                        <div className="overflow-hidden rounded-xl border border-zinc-200 bg-white">
                          <div className="overflow-x-auto">
                            <table className="w-full border-collapse text-left text-[11px]">
                              <thead>
                                <tr className="border-b border-zinc-200/80 bg-zinc-50/80 text-[11px] font-medium text-zinc-500">
                                  <th className="whitespace-nowrap px-3 py-2 font-medium">
                                    {L('表情 · 路由', 'Emoji · Route')}
                                  </th>
                                  <th className="px-3 py-2 font-medium">{L('消息与说明', 'Message & Details')}</th>
                                  <th className="whitespace-nowrap px-3 py-2 text-right font-medium">
                                    {L('状态', 'Status')}
                                  </th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-zinc-100">
                                {reactionDiagnostics.data!.triggers.slice(0, 5).map(trigger => (
                                  <tr key={trigger.key} className="transition-colors hover:bg-zinc-50/80">
                                    <td className="whitespace-nowrap px-3 py-2 align-middle">
                                      <div className="font-medium text-zinc-800">{trigger.emoji}</div>
                                      <div className="text-[10px] text-zinc-400">
                                        {trigger.route} · {trigger.operatorType ?? 'unknown'}
                                      </div>
                                    </td>
                                    <td className="max-w-[320px] px-3 py-2 align-middle">
                                      <div className="truncate font-mono text-[10px] text-zinc-600">
                                        {trigger.messageId}
                                      </div>
                                      {trigger.reason && (
                                        <div className="mt-0.5 truncate text-[10px] text-zinc-400">{trigger.reason}</div>
                                      )}
                                    </td>
                                    <td className="whitespace-nowrap px-3 py-2 text-right align-middle">
                                      <span
                                        className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium ${
                                          trigger.state === 'dispatched'
                                            ? 'bg-emerald-50 text-emerald-700'
                                            : trigger.state === 'failed'
                                              ? 'bg-red-50 text-red-700'
                                              : trigger.state === 'ignored'
                                                ? 'bg-zinc-100 text-zinc-500'
                                                : 'bg-amber-50 text-amber-700'
                                        }`}
                                      >
                                        {reactionStateLabel(trigger.state, locale)}
                                      </span>
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </SettingsDisclosureSection>

              {savedNotice && !dirty && (
                <div
                  role="status"
                  data-testid="lark-reaction-saved-banner"
                  className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-[12px] font-medium text-emerald-800"
                >
                  <CheckCircle2 size={14} className="shrink-0 text-emerald-600" />
                  <span>{savedNotice}</span>
                </div>
              )}

              {formError && (
                <div
                  role="alert"
                  className="rounded-xl border border-red-200 bg-red-50 px-3 py-2.5 text-[12px] leading-5 text-red-700"
                >
                  {errorText(formError)}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* 单一统一保存栏（与机器人面板底栏视觉一致，绝不出现双保存栏） */}
      <div
        data-testid="lark-reaction-footer"
        className="shrink-0 border-t border-zinc-100 bg-white px-4 py-2.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6 sm:py-3"
      >
        <div className={embedded ? 'mx-auto max-w-3xl' : ''}>
          <div className="flex items-center gap-2">
            <span className="hidden min-w-0 truncate text-[12px] text-zinc-400 sm:inline">
              {dirty
                ? L('有未保存的表情触发策略改动', 'Unsaved emoji trigger changes')
                : L('全局策略 · 绑定机器人的群聊共享生效', 'Global policy · shared across bound bot chats')}
            </span>
            <div className="ml-auto flex min-w-0 flex-1 items-center justify-end gap-2 sm:flex-none sm:gap-1.5">
              {dirty && (
                <button
                  type="button"
                  data-testid="lark-reaction-discard-btn"
                  disabled={saveConfig.isPending}
                  onClick={handleDiscard}
                  className="ui-press h-11 shrink-0 rounded-xl border border-zinc-200 px-3 text-[13px] font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-45 sm:h-auto sm:rounded-md sm:px-2.5 sm:py-1.5 sm:text-xs"
                >
                  {L('放弃改动', 'Discard')}
                </button>
              )}
              {!embedded && (
                <button
                  type="button"
                  onClick={onClose}
                  className="ui-press h-11 shrink-0 rounded-xl border border-zinc-200 px-3.5 text-[13.5px] font-medium text-zinc-700 hover:bg-zinc-100 sm:h-auto sm:rounded-md sm:border-transparent sm:px-3 sm:py-1.5 sm:text-xs sm:text-zinc-600"
                >
                  {L('取消', 'Cancel')}
                </button>
              )}
              <button
                type="button"
                data-testid="lark-reaction-save-btn"
                disabled={!dirty || saveConfig.isPending}
                onClick={() => saveConfig.mutate()}
                className="ui-press h-11 min-w-[96px] flex-1 rounded-xl bg-zinc-900 px-4 text-[14px] font-medium text-white hover:bg-zinc-700 active:scale-[.98] disabled:cursor-not-allowed disabled:opacity-35 sm:h-auto sm:min-w-20 sm:flex-none sm:rounded-md sm:px-3 sm:py-1.5 sm:text-xs"
              >
                {saveConfig.isPending ? L('保存中', 'Saving') : L('保存策略', 'Save Policy')}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
