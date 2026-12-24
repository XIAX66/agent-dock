import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Switch } from 'antd';
import { formatLarkListeningDisabledCopy } from '@agent-dock/agent-dock-shared';
import {
  Bot,
  CheckCircle2,
  ChevronRight,
  Copy,
  Radio,
  SlidersHorizontal,
  Sparkles,
  Terminal
} from 'lucide-react';
import { BotAvatar } from './AgentIcon';
import {
  api,
  type LarkAvatarConfigRecord,
  type LarkAvatarReactionMultiBotMode,
  type LarkAvatarReactionRoute,
  type LarkAvatarReactionSessionScope,
  type LarkAvatarReactionTargetScope,
  type LarkBotConfig,
  type LarkBotReactionTriggerConfig,
  type LarkBotReactionTriggerConfigInput,
  type LarkConfig
} from './api';
import { useCompanion } from './companion/useCompanion';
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
  normalizeLarkAvatarReactionMultiBotMode,
  normalizeLarkAvatarReactionRoute,
  normalizeLarkAvatarReactionSessionScope,
  normalizeLarkAvatarReactionTargetScope
} from './lark-avatar-config-form';
import { reactionEmojiListPayload } from './lark-avatar-emoji';
import { DEFAULT_LARK_BOT_REACTION_TRIGGER, resolveBotReactionTriggerConfig } from './lark-config-form';
import { ReactionTriggerEmojiCard } from './ReactionEmojiPicker';
import { useSettingsDeepLink, useSettingsDirtyGuard } from './settings/settings-context';
import { focusInvalidField } from './settings/form-validation';
import {
  SettingsCard,
  SettingsDisclosureSection,
  SettingsEmptyOrErrorCard,
  SettingsSectionHeader,
  SettingsStatusPill
} from './settings/SettingsPrimitives';
import { SlidingSegmented } from './ui-controls';

const errorText = (error: unknown) => (error instanceof Error ? error.message : error ? String(error) : '');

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
      className={`w-full sm:h-9 ${className}`}
      itemClassName="px-2 whitespace-nowrap"
    />
  );
}

export interface LarkReactionTriggerPanelProps {
  larkConfig?: LarkConfig;
  larkConfigPending?: boolean;
  /** 可选：初始选中的机器人 appId（如从某机器人设置页跳转进来时自动定位到该机器人）。 */
  initialAppId?: string | null;
  embedded?: boolean;
  onClose(): void;
  onOpenBot(appId: string, step: 1 | 2, options?: { openDisplay?: boolean }): void;
  onOpenListenerPipeline?(): void;
}

interface ReactionFormSnapshot {
  enabled: boolean;
  emojisKey: string;
  route: LarkAvatarReactionRoute;
  replyEnabled: boolean;
  replyMode: 'reply' | 'thread';
  ignoreBots: boolean;
  targetScope: LarkAvatarReactionTargetScope;
  directed: boolean;
  multiBotMode: LarkAvatarReactionMultiBotMode;
  sessionScope: LarkAvatarReactionSessionScope;
}

/** 构造机器人维度保存 payload（`PUT /api/lark/bots/:appId/reaction-trigger`，Issue #159）。 */
export function buildLarkBotReactionTriggerPayload(input: {
  enabled: boolean;
  emojis: readonly string[];
  route: LarkAvatarReactionRoute;
  replyEnabled: boolean;
  replyMode: 'reply' | 'thread';
  ignoreBots: boolean;
  targetScope: LarkAvatarReactionTargetScope;
  directed: boolean;
  multiBotMode: LarkAvatarReactionMultiBotMode;
  sessionScope: LarkAvatarReactionSessionScope;
}): LarkBotReactionTriggerConfigInput {
  const { reactionTriggerEmojis } = reactionEmojiListPayload(input.emojis);
  return {
    enabled: input.enabled,
    emojis: reactionTriggerEmojis,
    route: input.route,
    replyEnabled: input.replyEnabled,
    replyMode: input.replyMode,
    ignoreBots: input.ignoreBots,
    targetScope: input.targetScope,
    directed: input.directed,
    multiBotMode: input.multiBotMode,
    sessionScope: input.sessionScope
  };
}

/**
 * 兼容导出：构造旧格式 payload（供历史单测/调用方兼容使用；新 UI 保存路径已统一切至机器人维度）。
 */
export function buildLarkReactionTriggerSavePayload(input: {
  reactionTriggerEnabled: boolean;
  reactionTriggerEmojis: readonly string[];
  reactionTriggerRoute: LarkAvatarReactionRoute;
  reactionTriggerIgnoreBots: boolean;
  reactionTriggerBotAppIds?: string[];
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
    reactionTriggerBotAppIds: input.reactionTriggerBotAppIds ?? [],
    reactionTriggerTargetScope: input.reactionTriggerTargetScope,
    reactionTriggerDirected: input.reactionTriggerDirected,
    reactionTriggerMultiBotMode: input.reactionTriggerMultiBotMode,
    reactionSessionScope: input.reactionSessionScope,
    reactionReplyEnabled: input.reactionReplyEnabled,
    reactionReplyMode: input.reactionReplyMode
  };
}

const DEFAULT_SNAPSHOT: ReactionFormSnapshot = {
  enabled: DEFAULT_LARK_BOT_REACTION_TRIGGER.enabled,
  emojisKey: '',
  route: DEFAULT_LARK_BOT_REACTION_TRIGGER.route,
  replyEnabled: DEFAULT_LARK_BOT_REACTION_TRIGGER.replyEnabled,
  replyMode: DEFAULT_LARK_BOT_REACTION_TRIGGER.replyMode,
  ignoreBots: DEFAULT_LARK_BOT_REACTION_TRIGGER.ignoreBots,
  targetScope: DEFAULT_LARK_BOT_REACTION_TRIGGER.targetScope,
  directed: DEFAULT_LARK_BOT_REACTION_TRIGGER.directed,
  multiBotMode: DEFAULT_LARK_BOT_REACTION_TRIGGER.multiBotMode,
  sessionScope: DEFAULT_LARK_BOT_REACTION_TRIGGER.sessionScope
};

/**
 * 计算表情触发面板默认选中的机器人（Issue #159）：
 * 优先级：显式 initialAppId > 深链 itemId > 已启用 (enabled === true) > 已配置非空触发表情 (emojis.length > 0) > 已迁移/持久化标记 (reactionTriggerConfigured === true) > bots[0]。
 * 避免所有机器人处于关闭态时直接落到空白的 bots[0]，误导用户以为已有表情配置丢失。
 */
export function selectDefaultReactionTriggerBotAppId(
  bots: readonly Pick<LarkBotConfig, 'appId' | 'listening' | 'reactionTrigger' | 'reactionTriggerConfigured'>[],
  options: {
    initialAppId?: string | null;
    deepLinkItemId?: string | null;
    legacyAvatarConfig?: LarkAvatarConfigRecord['config'] | null;
  } = {}
): string {
  if (bots.length === 0) return '';
  if (options.initialAppId && bots.some(b => b.appId === options.initialAppId)) {
    return options.initialAppId;
  }
  if (options.deepLinkItemId && bots.some(b => b.appId === options.deepLinkItemId)) {
    return options.deepLinkItemId;
  }
  const resolved = bots.map(bot => ({
    bot,
    cfg: resolveBotReactionTriggerConfig(bot, options.legacyAvatarConfig)
  }));
  const enabledBot = resolved.find(item => item.cfg.enabled);
  if (enabledBot) return enabledBot.bot.appId;
  const nonEmptyEmojiBot = resolved.find(item => item.cfg.emojis.length > 0);
  if (nonEmptyEmojiBot) return nonEmptyEmojiBot.bot.appId;
  const configuredBot = resolved.find(item => item.bot.reactionTriggerConfigured === true);
  if (configuredBot) return configuredBot.bot.appId;
  return bots[0]?.appId ?? '';
}

export function LarkReactionTriggerPanel({
  larkConfig,
  larkConfigPending = false,
  initialAppId,
  embedded = false,
  onClose,
  onOpenBot,
  onOpenListenerPipeline
}: LarkReactionTriggerPanelProps) {
  const L = useBi();
  const locale = useLocale();
  const qc = useQueryClient();
  const { deepLink, inSettingsCenter, navigateDeep, onAdopt } = useSettingsDeepLink('lark');
  const companion = useCompanion();

  // 仅用于单版本读路径回退（存量尚未落盘 bot.reactionTrigger 时的兼容展示）
  const avatarConfig = useQuery({
    queryKey: ['lark-avatar-config'],
    queryFn: api.larkAvatarConfig
  });

  const bots = larkConfig?.bots ?? [];
  const defaultBotAppId = useMemo(
    () =>
      selectDefaultReactionTriggerBotAppId(bots, {
        initialAppId,
        deepLinkItemId: deepLink?.itemId,
        legacyAvatarConfig: avatarConfig.data?.config
      }),
    [initialAppId, deepLink?.itemId, bots, avatarConfig.data?.config]
  );

  const [selectedBotId, setSelectedBotId] = useState<string>(() => defaultBotAppId);
  const hasUserSelectedBotRef = useRef(false);
  const [pendingSwitchBotId, setPendingSwitchBotId] = useState<string | null>(null);
  const [confirmApplyAll, setConfirmApplyAll] = useState(false);
  const [emojiValidationError, setEmojiValidationError] = useState<string>();

  // 当机器人列表首次加载、异步回退配置就绪或当前选中的机器人被移除时自动校准选中项
  useEffect(() => {
    if (bots.length === 0) {
      setSelectedBotId('');
      return;
    }
    if (
      !selectedBotId
      || !bots.some(b => b.appId === selectedBotId)
      || (!hasUserSelectedBotRef.current && !dirtyRef.current && selectedBotId !== defaultBotAppId)
    ) {
      setSelectedBotId(defaultBotAppId);
    }
  }, [bots, selectedBotId, defaultBotAppId]);

  // 当父级显式传入新 initialAppId 时同步定位
  const prevInitialRef = useRef(initialAppId);
  useEffect(() => {
    if (initialAppId && initialAppId !== prevInitialRef.current && bots.some(b => b.appId === initialAppId)) {
      prevInitialRef.current = initialAppId;
      setSelectedBotId(initialAppId);
    }
  }, [initialAppId, bots]);

  const activeBot: LarkBotConfig | undefined = useMemo(
    () => bots.find(b => b.appId === selectedBotId) ?? bots[0],
    [bots, selectedBotId]
  );

  const effectiveBotTrigger = useMemo(
    () => resolveBotReactionTriggerConfig(activeBot, avatarConfig.data?.config),
    [activeBot, avatarConfig.data?.config]
  );

  const [enabled, setEnabled] = useState(() => effectiveBotTrigger.enabled);
  const [emojis, setEmojis] = useState<string[]>(() => effectiveBotTrigger.emojis);
  const [route, setRoute] = useState<LarkAvatarReactionRoute>(() => effectiveBotTrigger.route);
  const [replyEnabled, setReplyEnabled] = useState(() => effectiveBotTrigger.replyEnabled);
  const [replyMode, setReplyMode] = useState<'reply' | 'thread'>(() => effectiveBotTrigger.replyMode);
  const [ignoreBots, setIgnoreBots] = useState(() => effectiveBotTrigger.ignoreBots);
  const [targetScope, setTargetScope] = useState<LarkAvatarReactionTargetScope>(() => effectiveBotTrigger.targetScope);
  const [directed, setDirected] = useState(() => effectiveBotTrigger.directed);
  const [multiBotMode, setMultiBotMode] = useState<LarkAvatarReactionMultiBotMode>(() => effectiveBotTrigger.multiBotMode);
  const [sessionScope, setSessionScope] = useState<LarkAvatarReactionSessionScope>(() => effectiveBotTrigger.sessionScope);

  const [advOpen, setAdvOpen] = useState(false);
  const [baselineSnapshot, setBaselineSnapshot] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string>();
  const hydratedBotKeyRef = useRef<string | null>(null);
  const dirtyRef = useRef(false);

  const serializeForm = useCallback((snapshot: ReactionFormSnapshot) => JSON.stringify(snapshot), []);

  const hydrateFromTrigger = useCallback(
    (cfg: LarkBotReactionTriggerConfig | undefined) => {
      if (!cfg) {
        setEnabled(DEFAULT_SNAPSHOT.enabled);
        setEmojis([]);
        setRoute(DEFAULT_SNAPSHOT.route);
        setReplyEnabled(DEFAULT_SNAPSHOT.replyEnabled);
        setReplyMode(DEFAULT_SNAPSHOT.replyMode);
        setIgnoreBots(DEFAULT_SNAPSHOT.ignoreBots);
        setTargetScope(DEFAULT_SNAPSHOT.targetScope);
        setDirected(DEFAULT_SNAPSHOT.directed);
        setMultiBotMode(DEFAULT_SNAPSHOT.multiBotMode);
        setSessionScope(DEFAULT_SNAPSHOT.sessionScope);
        setBaselineSnapshot(serializeForm(DEFAULT_SNAPSHOT));
        return;
      }
      const nextRoute = normalizeLarkAvatarReactionRoute(cfg.route);
      const nextReplyMode: 'reply' | 'thread' = cfg.replyMode === 'thread' ? 'thread' : 'reply';
      const nextTargetScope = normalizeLarkAvatarReactionTargetScope(cfg.targetScope);
      const nextMultiBotMode = normalizeLarkAvatarReactionMultiBotMode(cfg.multiBotMode);
      const nextSessionScope = normalizeLarkAvatarReactionSessionScope(cfg.sessionScope);
      const nextEmojis = [...cfg.emojis];

      setEnabled(cfg.enabled);
      setEmojis(nextEmojis);
      setRoute(nextRoute);
      setReplyEnabled(cfg.replyEnabled);
      setReplyMode(nextReplyMode);
      setIgnoreBots(cfg.ignoreBots);
      setTargetScope(nextTargetScope);
      setDirected(cfg.directed);
      setMultiBotMode(nextMultiBotMode);
      setSessionScope(nextSessionScope);
      setBaselineSnapshot(
        serializeForm({
          enabled: cfg.enabled,
          emojisKey: nextEmojis.join(','),
          route: nextRoute,
          replyEnabled: cfg.replyEnabled,
          replyMode: nextReplyMode,
          ignoreBots: cfg.ignoreBots,
          targetScope: nextTargetScope,
          directed: cfg.directed,
          multiBotMode: nextMultiBotMode,
          sessionScope: nextSessionScope
        })
      );
    },
    [serializeForm]
  );

  const currentSnapshot = useMemo(
    () =>
      serializeForm({
        enabled,
        emojisKey: emojis.join(','),
        route,
        replyEnabled,
        replyMode,
        ignoreBots,
        targetScope,
        directed,
        multiBotMode,
        sessionScope
      }),
    [serializeForm, enabled, emojis, route, replyEnabled, replyMode, ignoreBots, targetScope, directed, multiBotMode, sessionScope]
  );

  const dirty = baselineSnapshot !== null && currentSnapshot !== baselineSnapshot;
  dirtyRef.current = dirty;

  // 切换机器人或远端刷新时按当前机器人水合（编辑中绝不静默覆写）
  const remoteBotKey = activeBot
    ? `${activeBot.appId}:${JSON.stringify(effectiveBotTrigger)}`
    : 'none';
  useEffect(() => {
    if (larkConfigPending) return;
    const prevKey = hydratedBotKeyRef.current;
    const prevBotId = prevKey ? prevKey.split(':')[0] : null;
    const switchedBot = Boolean(activeBot && prevBotId !== activeBot.appId);
    if (!switchedBot && prevKey === remoteBotKey) return;
    if (!switchedBot && dirtyRef.current) return;
    hydratedBotKeyRef.current = remoteBotKey;
    hydrateFromTrigger(activeBot ? effectiveBotTrigger : undefined);
    setConfirmApplyAll(false);
    setPendingSwitchBotId(null);
  }, [larkConfigPending, activeBot, remoteBotKey, effectiveBotTrigger, hydrateFromTrigger]);

  // 深链展开高级折叠区
  const lastHandledDeepLinkRef = useRef<typeof deepLink>(null);
  useEffect(() => {
    if (!deepLink || lastHandledDeepLinkRef.current === deepLink) return;
    lastHandledDeepLinkRef.current = deepLink;
    if (deepLink.itemId && bots.some(b => b.appId === deepLink.itemId)) {
      setSelectedBotId(deepLink.itemId);
    }
    if (
      deepLink.expandAdvancedGroup === 'reaction-trigger-advanced' ||
      deepLink.fieldAnchor === 'reaction-trigger-advanced' ||
      deepLink.fieldAnchor === 'reaction-session-scope' ||
      deepLink.fieldAnchor === 'reaction-multi-bot-direction'
    ) {
      setAdvOpen(true);
    }
  }, [deepLink, bots]);

  const invalidateAll = useCallback(() => {
    void qc.invalidateQueries({ queryKey: ['lark-config'] });
    void qc.invalidateQueries({ queryKey: ['lark-avatar-reaction-diagnostics'] });
    void qc.invalidateQueries({ queryKey: ['lark-avatar-config'] });
  }, [qc]);

  const currentPayload = useCallback(
    () =>
      buildLarkBotReactionTriggerPayload({
        enabled,
        emojis,
        route,
        replyEnabled,
        replyMode,
        ignoreBots,
        targetScope,
        directed,
        multiBotMode,
        sessionScope
      }),
    [enabled, emojis, route, replyEnabled, replyMode, ignoreBots, targetScope, directed, multiBotMode, sessionScope]
  );

  const saveBotTrigger = useMutation({
    mutationFn: () => {
      if (!activeBot) throw new Error('No Lark bot selected');
      return api.saveLarkBotReactionTrigger(activeBot.appId, currentPayload());
    },
    onSuccess: res => {
      qc.setQueryData(['lark-config'], res.config);
      const updated = res.bot?.reactionTrigger;
      if (updated) {
        hydratedBotKeyRef.current = `${res.bot!.appId}:${JSON.stringify(updated)}`;
        hydrateFromTrigger(updated);
      }
      setSavedNotice(
        L(
          `已保存「${activeBot?.name || activeBot?.appId}」的表情触发规则`,
          `Saved emoji trigger rules for "${activeBot?.name || activeBot?.appId}"`
        )
      );
      invalidateAll();
    }
  });

  const applyToAllBots = useMutation({
    mutationFn: () =>
      api.applyLarkReactionTriggerToAll({
        ...(activeBot ? { sourceAppId: activeBot.appId } : {}),
        reactionTrigger: currentPayload()
      }),
    onSuccess: res => {
      qc.setQueryData(['lark-config'], res.config);
      if (activeBot) {
        hydratedBotKeyRef.current = `${activeBot.appId}:${JSON.stringify(res.appliedConfig)}`;
        hydrateFromTrigger(res.appliedConfig);
      }
      setConfirmApplyAll(false);
      setSavedNotice(
        L(
          `已将当前表情触发规则应用到全部 ${res.updatedAppIds.length} 个机器人`,
          `Applied current emoji trigger rules to all ${res.updatedAppIds.length} bot(s)`
        )
      );
      invalidateAll();
    }
  });

  const handleSaveForGuard = useCallback(async () => {
    if (!activeBot) return true;
    try {
      await saveBotTrigger.mutateAsync();
      return true;
    } catch {
      return false;
    }
  }, [activeBot, saveBotTrigger]);

  const handleDiscard = useCallback(() => {
    hydrateFromTrigger(activeBot ? effectiveBotTrigger : undefined);
    setSavedNotice(undefined);
    setConfirmApplyAll(false);
  }, [activeBot, effectiveBotTrigger, hydrateFromTrigger]);

  useSettingsDirtyGuard('lark-reaction-trigger', {
    dirty,
    saving: saveBotTrigger.isPending || applyToAllBots.isPending,
    label: L('飞书机器人 · 表情触发', 'Lark Bots · Emoji Trigger'),
    onSave: handleSaveForGuard,
    onDiscard: handleDiscard
  });

  const requestSelectBot = (targetId: string) => {
    if (targetId === activeBot?.appId) return;
    if (dirty) {
      setPendingSwitchBotId(targetId);
      return;
    }
    hasUserSelectedBotRef.current = true;
    setSavedNotice(undefined);
    setSelectedBotId(targetId);
  };

  const hasMainSession = Boolean(companion.adopted && companion.mainSession);
  const mainSessionMissing = enabled && route === 'main' && !hasMainSession;
  const activeBotOffline = Boolean(
    activeBot && enabled && (larkConfig?.listeningDisabled || !activeBot.listening || activeBot.reactionResponseEnabled === false)
  );

  const triggerAdoptMain = useCallback(() => {
    if (onAdopt) {
      onAdopt();
    } else if (inSettingsCenter) {
      navigateDeep({ category: 'automation', section: 'assistant', fieldAnchor: 'assistant-main-session' });
    }
  }, [onAdopt, inSettingsCenter, navigateDeep]);

  const reactionRouteOptions = useMemo(() => getLarkAvatarReactionRouteOptions(locale), [locale]);
  const reactionTargetScopeOptions = useMemo(() => getLarkAvatarReactionTargetScopeOptions(locale), [locale]);
  const reactionMultiBotOptions = useMemo(() => getLarkAvatarReactionMultiBotOptions(locale), [locale]);
  const reactionSessionScopeOptions = useMemo(() => getLarkAvatarReactionSessionScopeOptions(locale), [locale]);

  const advCustomized =
    (replyMode !== 'reply' ? 1 : 0) +
    (!ignoreBots ? 1 : 0) +
    (targetScope !== DEFAULT_LARK_AVATAR_REACTION_TARGET_SCOPE ? 1 : 0) +
    (!directed ? 1 : 0) +
    (multiBotMode !== DEFAULT_LARK_AVATAR_REACTION_MULTI_BOT_MODE ? 1 : 0) +
    (sessionScope !== DEFAULT_LARK_AVATAR_REACTION_SESSION_SCOPE ? 1 : 0);

  const formError = saveBotTrigger.error ?? applyToAllBots.error;

  return (
    <div data-testid="lark-reaction-trigger-panel" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 sm:px-6 sm:py-5">
        <div className={embedded ? 'mx-auto max-w-3xl space-y-3.5' : 'space-y-3.5'}>
          {larkConfigPending ? (
            <div className="space-y-2.5">
              <div className="h-11 ui-skeleton rounded-xl bg-zinc-100" />
              <div className="h-28 ui-skeleton rounded-xl bg-zinc-100" />
            </div>
          ) : bots.length === 0 ? (
            <SettingsEmptyOrErrorCard
              kind="empty"
              title={L('请先添加至少一个飞书机器人', 'Add a Lark Bot First')}
              description={L(
                '表情触发规则已按机器人维度独立维护：哪个机器人收到表情事件，就按该机器人自己的规则评估与派发。',
                'Emoji trigger rules are configured per Lark Bot: whichever bot receives the reaction evaluates and dispatches with its own rules.'
              )}
              actionLabel={L('添加飞书机器人', 'Add Lark Bot')}
              onAction={() => onOpenBot('', 1)}
            />
          ) : (
            <>
              {/* 机器人维度选择器（改 A 不影响 B，替代旧全局共享策略 + 绑定监听机器人） */}
              <div
                data-testid="lark-reaction-bot-selector"
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-200 bg-zinc-50/70 px-3 py-2"
              >
                <div
                  role="tablist"
                  aria-label={L('选择要配置表情触发的机器人', 'Select Lark bot for emoji trigger settings')}
                  className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5"
                >
                  {bots.map(bot => {
                    const selected = bot.appId === activeBot?.appId;
                    const cfg = resolveBotReactionTriggerConfig(bot, avatarConfig.data?.config);
                    const healthy = bot.listening && bot.reactionResponseEnabled !== false && !larkConfig?.listeningDisabled;
                    return (
                      <button
                        key={bot.appId}
                        type="button"
                        role="tab"
                        aria-selected={selected}
                        data-testid={`lark-reaction-bot-tab-${bot.appId}`}
                        onClick={() => requestSelectBot(bot.appId)}
                        className={`ui-press inline-flex min-h-[40px] max-w-[230px] items-center gap-1.5 rounded-xl border px-2.5 text-[12.5px] font-medium transition-colors sm:min-h-0 sm:h-8 sm:rounded-lg sm:text-[12px] ${
                          selected
                            ? 'border-zinc-300 bg-white text-zinc-900 shadow-sm'
                            : 'border-transparent bg-transparent text-zinc-600 hover:bg-white/80 hover:text-zinc-900'
                        }`}
                      >
                        {bot.avatarUrl ? (
                          <BotAvatar url={bot.avatarUrl} size={14} className="h-3.5 w-3.5 shrink-0 rounded-sm object-cover" />
                        ) : (
                          <Bot size={13} className="shrink-0 text-zinc-400" />
                        )}
                        <span className="truncate">{bot.tabLabel || bot.name || bot.appId}</span>
                        <span
                          aria-hidden="true"
                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                            !cfg.enabled
                              ? 'bg-zinc-300'
                              : healthy
                                ? 'bg-emerald-500'
                                : 'bg-amber-500'
                          }`}
                        />
                      </button>
                    );
                  })}
                </div>
                {onOpenListenerPipeline && (
                  <button
                    type="button"
                    data-testid="lark-reaction-open-pipeline-btn"
                    onClick={onOpenListenerPipeline}
                    className="inline-flex min-h-[40px] shrink-0 items-center gap-1 rounded-xl border border-zinc-200 bg-white px-2.5 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50 hover:text-zinc-900 sm:min-h-0 sm:h-8 sm:rounded-lg sm:text-[11.5px]"
                  >
                    <Radio size={12} className="text-accent" />
                    <span>{L('查看监听链路', 'Listener Pipeline')}</span>
                    <ChevronRight size={11} />
                  </button>
                )}
              </div>

              {/* 切机器人未保存内联确认条（零浏览器原生 confirm） */}
              {pendingSwitchBotId && (
                <div
                  role="alert"
                  data-testid="lark-reaction-switch-guard"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50/80 px-3.5 py-2.5 text-[12px] text-amber-900"
                >
                  <span>
                    {L(
                      `「${activeBot?.name || activeBot?.appId}」有未保存的表情触发修改，切换前是否放弃？`,
                      `"${activeBot?.name || activeBot?.appId}" has unsaved changes. Discard and switch?`
                    )}
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setPendingSwitchBotId(null)}
                      className="inline-flex min-h-[36px] items-center rounded-lg border border-amber-300 bg-white px-2.5 text-[11.5px] font-medium text-amber-900 hover:bg-amber-50 sm:min-h-0 sm:h-7"
                    >
                      {L('继续编辑', 'Keep Editing')}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const target = pendingSwitchBotId;
                        hasUserSelectedBotRef.current = true;
                        setPendingSwitchBotId(null);
                        setSavedNotice(undefined);
                        setSelectedBotId(target);
                      }}
                      className="inline-flex min-h-[36px] items-center rounded-lg bg-amber-700 px-2.5 text-[11.5px] font-medium text-white hover:bg-amber-800 sm:min-h-0 sm:h-7"
                    >
                      {L('放弃并切换', 'Discard & Switch')}
                    </button>
                  </div>
                </div>
              )}

              {/* 核心策略卡片：仅保留高频 4 项（开关 / 触发表情 / 命中路由 / 回发飞书） */}
              <SettingsCard data-testid="lark-reaction-core-card">
                <SettingsSectionHeader
                  icon={Sparkles}
                  title={L(
                    `${activeBot?.name || activeBot?.appId} · 表情触发任务`,
                    `${activeBot?.name || activeBot?.appId} · Emoji Trigger`
                  )}
                  description={L(
                    '哪个机器人收到消息表情，就按该机器人自己的规则评估与派发；修改本机器人不会影响其他机器人。',
                    'Whichever bot receives the reaction evaluates and dispatches with its own rules; editing this bot does not affect other bots.'
                  )}
                  badge={
                    <div className="flex flex-wrap items-center gap-1.5">
                      <SettingsStatusPill tone="neutral" size="xs">
                        {L('机器人独立规则', 'Per-Bot Rule')}
                      </SettingsStatusPill>
                      <SettingsStatusPill
                        tone={enabled ? (activeBotOffline ? 'warn' : 'ok') : 'neutral'}
                        dot
                        size="xs"
                      >
                        {enabled
                          ? activeBotOffline
                            ? L('链路待恢复', 'Link Needs Fix')
                            : L('已开启', 'Enabled')
                          : L('未开启', 'Off')}
                      </SettingsStatusPill>
                    </div>
                  }
                />

                <div className="space-y-3">
                  {activeBot && activeBotOffline && (
                    <div data-testid="lark-reaction-bot-warning">
                      <SettingsEmptyOrErrorCard
                        kind="warning"
                        compact
                        title={
                          larkConfig?.listeningDisabled
                            ? L('当前实例已禁用机器人监听', 'Bot Listening Disabled on Instance')
                            : activeBot.reactionResponseEnabled === false
                              ? L('当前机器人关闭了「表情回应」', 'Emoji Reactions Turned Off on This Bot')
                              : L('当前机器人尚未开启监听', 'This Bot Is Not Listening')
                        }
                        description={
                          larkConfig?.listeningDisabled
                            ? formatLarkListeningDisabledCopy(larkConfig.listeningDisabledSource, locale).reactionTriggerBannerDescription
                            : L(
                                '请先恢复本机器人的 WS 长连接与「表情回应」开关，否则入站表情事件无法到达。',
                                'Restore this bot\'s WebSocket listener and Emoji Reactions switch so inbound reaction events can arrive.'
                              )
                        }
                        actionLabel={
                          onOpenListenerPipeline
                            ? L('前往监听链路一键恢复', 'Open Listener Pipeline')
                            : L('前往机器人设置', 'Open Bot Settings')
                        }
                        onAction={() => {
                          if (onOpenListenerPipeline) {
                            onOpenListenerPipeline();
                          } else {
                            onOpenBot(activeBot.appId, 1, { openDisplay: activeBot.reactionResponseEnabled === false });
                          }
                        }}
                      />
                    </div>
                  )}

                  {mainSessionMissing && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50/70 px-3.5 py-2.5">
                      <div className="min-w-0 flex-1">
                        <p className="text-[12px] font-medium text-amber-900">
                          {L('路由指向主会话，但尚未认领主会话', 'Route targets Main Session, which is not adopted')}
                        </p>
                        <p className="mt-0.5 text-[11px] leading-4 text-amber-800">
                          {L('请先认领主会话，或将下方命中后路由改选「先询问 / 独立轮次」。', 'Adopt a Main Session first, or choose Ask / Independent below.')}
                        </p>
                      </div>
                      <button
                        type="button"
                        data-testid="diag-fix-adopt-main-btn"
                        onClick={triggerAdoptMain}
                        className="inline-flex min-h-[40px] shrink-0 items-center gap-0.5 rounded-lg border border-amber-300 bg-white px-2.5 text-[11.5px] font-semibold text-amber-900 hover:bg-amber-50 sm:min-h-0 sm:h-7 sm:text-[11px]"
                      >
                        <span>{L('去认领主会话', 'Adopt Main Session')}</span>
                        <ChevronRight size={11} />
                      </button>
                    </div>
                  )}

                  {/* 1. 启用开关 */}
                  <div className="rounded-xl border border-zinc-200 px-3.5 py-3" data-settings-field="reaction-trigger-enabled">
                    <div className="flex items-center justify-between gap-4">
                      <div className="min-w-0 flex-1">
                        <p className="text-[13px] font-medium text-zinc-900">
                          {L('启用表情触发', 'Enable Emoji Trigger')}
                        </p>
                        <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">
                          {L(
                            '开启后，对本机器人所在群聊/私聊的任意消息贴指定表情即可自动派发任务（与机器人第 1 步「表情回应与交互确认」互不干扰）。',
                            'When on, reacting to any message in this bot\'s chats dispatches a turn (independent from Step 1 Emoji Reactions & Confirmation).'
                          )}
                        </p>
                      </div>
                      <Switch
                        size="small"
                        className="shrink-0"
                        aria-label={L('启用表情触发', 'Enable Emoji Trigger')}
                        checked={enabled}
                        onChange={checked => {
                          setSavedNotice(undefined);
                          setEnabled(checked);
                          if (checked && emojis.length === 0) {
                            setEmojis([DEFAULT_LARK_AVATAR_REACTION_TRIGGER_EMOJI]);
                          }
                        }}
                      />
                    </div>
                  </div>

                  {/* 2. 触发 Emoji（多选） */}
                  <ReactionTriggerEmojiCard
                    values={emojis}
                    onChange={values => {
                      setSavedNotice(undefined);
                      setEmojiValidationError(undefined);
                      setEmojis(values);
                    }}
                    enabled={enabled}
                    error={emojiValidationError}
                  />

                  {/* 3. 命中后路由（先询问 / 主会话 / 独立轮次） */}
                  <div className="rounded-xl border border-zinc-200 px-3.5 py-3" data-settings-field="reaction-trigger-route">
                    <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                      <div className="min-w-0">
                        <p className="text-[13px] font-medium text-zinc-900">
                          {L('命中后路由', 'Dispatch Route')}
                        </p>
                        <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">
                          {route === 'ask'
                            ? L('先询问：发轻量选择卡，由你决定发到主会话还是独立处理。', 'Ask first: sends a quick card to pick Main Session or Independent.')
                            : route === 'independent'
                              ? L('独立轮次：按高级区设置的复用粒度在独立会话中处理。', 'Independent: runs in an isolated session (scope configurable in Advanced).')
                              : L(`主会话：直接汇入当前主会话（${companion.name}）处理。`, `Main session: dispatches directly into Main Session (${companion.name}).`)}
                        </p>
                      </div>
                      <div className="w-full shrink-0 sm:w-[316px]">
                        <ReactionSegmented<LarkAvatarReactionRoute>
                          ariaLabel={L('命中后路由', 'Dispatch Route')}
                          value={route}
                          onChange={value => {
                            setSavedNotice(undefined);
                            setRoute(value);
                          }}
                          options={reactionRouteOptions}
                        />
                      </div>
                    </div>
                  </div>

                  {/* 4. 结果是否回发飞书 */}
                  <div className="rounded-xl border border-zinc-200 px-3.5 py-3" data-settings-field="reaction-reply-enabled">
                    <div className="flex items-center justify-between gap-4">
                      <div className="min-w-0 flex-1">
                        <p className="text-[13px] font-medium text-zinc-900">
                          {L('将结果发回飞书', 'Reply Back to Lark')}
                        </p>
                        <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">
                          {L(
                            '任务完成后由本机器人将最终答复静默回复到原消息（不含思考与工具过程）；关闭时结果仅保存在 AgentDock 本地。',
                            'Quietly posts the final answer back to the reacted message via this bot (without reasoning/tool chatter). Off = local only.'
                          )}
                        </p>
                      </div>
                      <Switch
                        size="small"
                        className="shrink-0"
                        aria-label={L('将结果发回飞书', 'Reply Back to Lark')}
                        checked={replyEnabled}
                        onChange={checked => {
                          setSavedNotice(undefined);
                          setReplyEnabled(checked);
                        }}
                      />
                    </div>
                    {enabled && !replyEnabled && (
                      <p className="mt-2 rounded-lg border border-amber-200/80 bg-amber-50/70 px-2.5 py-1.5 text-[11px] leading-4 text-amber-800">
                        {L(
                          '提示：已开启表情触发，但「发回飞书」关闭——回答只会留在本地 AgentDock，不会回复到飞书群。',
                          'Note: Trigger is on while Reply Back is off — answers stay in AgentDock without posting to Lark.'
                        )}
                      </p>
                    )}
                  </div>

                  {/* 飞书内快捷配置闭环提示 */}
                  <div
                    data-testid="lark-reaction-feishu-command-tip"
                    className="flex items-start gap-2.5 rounded-xl border border-zinc-200/80 bg-zinc-50/70 px-3.5 py-2.5 text-[11.5px] leading-5 text-zinc-600"
                  >
                    <Terminal size={14} className="mt-0.5 shrink-0 text-zinc-400" />
                    <div className="min-w-0 flex-1">
                      <span className="font-medium text-zinc-800">
                        {L('在飞书内直接修改高频项：', 'Quick edit inside Lark: ')}
                      </span>
                      {L(
                        '管理员在群聊或私聊中对本机器人发送 ',
                        'Admins can send '
                      )}
                      <code className="rounded bg-white px-1 py-0.5 font-mono text-[10.5px] text-zinc-800 ring-1 ring-zinc-200">
                        /reaction
                      </code>
                      {L(' 或 ', ' or ')}
                      <code className="rounded bg-white px-1 py-0.5 font-mono text-[10.5px] text-zinc-800 ring-1 ring-zinc-200">
                        {L('/表情触发', '/emoji-trigger')}
                      </code>
                      {L(
                        ' 即可唤起快捷设置卡或用指令调整以上 4 项（仅应用创建者 / 项目管理员 / 高权限白名单可改，变更自动记审计日志）。',
                        ' to this bot to open the quick settings card or run commands for these 4 items (admin-only with audit log).'
                      )}
                    </div>
                  </div>
                </div>
              </SettingsCard>

              {/* 高级策略折叠区：回发位置、独立会话复用粒度、目标范围、多机器人定向/仲裁、忽略机器人表情 */}
              <SettingsDisclosureSection
                groupId="reaction-trigger-advanced"
                icon={SlidersHorizontal}
                title={L('高级规则：回发方式、多机器人定向与会话复用', 'Advanced: Reply Placement, Multi-Bot Direction & Scope')}
                description={L(
                  '配置引用/话题回复方式、独立会话复用粒度、目标消息范围、多机器人隐式定向与仲裁及忽略机器人表情。',
                  'Configure reply placement, independent session reuse scope, target scope, multi-bot direction/arbitration, and bot-reaction filtering.'
                )}
                open={advOpen}
                onOpenChange={setAdvOpen}
                customizedCount={advCustomized}
                summaryChips={[
                  replyMode === 'thread' ? L('开话题回复', 'Thread reply') : L('引用回复', 'Quote reply'),
                  ...(route !== 'main'
                    ? [reactionSessionScopeOptions.find(o => o.value === sessionScope)?.label ?? sessionScope]
                    : []),
                  targetScope === 'own_bot_messages'
                    ? L('仅本机器人消息', 'Own bot messages')
                    : directed
                      ? L('多机隐式定向', 'Implicit direction')
                      : L('全部消息', 'All messages')
                ]}
              >
                <div className="space-y-3" data-settings-field="reaction-trigger-advanced">
                  {/* 回发位置（引用回复 / 开话题） */}
                  <div className="rounded-xl border border-zinc-200 px-3.5 py-3">
                    <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                      <div className="min-w-0">
                        <p className="text-[13px] font-medium text-zinc-900">
                          {L('飞书回发方式', 'Lark Reply Placement')}
                        </p>
                        <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">
                          {L(
                            '引用回复：引用原消息回复（若原消息在话题内则留在原话题）；开话题：以原消息为根开启新话题。',
                            'Quote reply stays in original thread if any; Thread opens a new thread rooted at the reacted message.'
                          )}
                        </p>
                      </div>
                      <div className="w-full shrink-0 sm:w-[240px]">
                        <ReactionSegmented<'reply' | 'thread'>
                          ariaLabel={L('飞书回发方式', 'Lark Reply Placement')}
                          value={replyMode}
                          onChange={value => {
                            setSavedNotice(undefined);
                            setReplyMode(value);
                          }}
                          options={[
                            { value: 'reply', label: L('引用回复', 'Quote reply') },
                            { value: 'thread', label: L('开话题', 'Thread') }
                          ]}
                        />
                      </div>
                    </div>
                  </div>

                  {/* 独立会话复用粒度 */}
                  <div className="rounded-xl border border-zinc-200 px-3.5 py-3" data-settings-field="reaction-session-scope">
                    <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                      <div className="min-w-0">
                        <p className="text-[13px] font-medium text-zinc-900">
                          {L('独立会话复用粒度', 'Independent Session Scope')}
                        </p>
                        <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">
                          {sessionScope === 'chat'
                            ? L('同群共用一个该机器人的表情触发会话（推荐默认），连续贴表情保持上下文连贯。', 'Shares one reaction session per chat for this bot (default).')
                            : sessionScope === 'thread'
                              ? L('话题内按话题复用，主消息流按群复用。', 'Reuses per thread inside threads, and per chat in the main stream.')
                              : L('每条被贴表情的消息单独新建一个独立会话。', 'Creates a fresh session for every reacted message.')}
                        </p>
                      </div>
                      <div className="w-full shrink-0 sm:w-[316px]">
                        <ReactionSegmented<LarkAvatarReactionSessionScope>
                          ariaLabel={L('独立会话复用粒度', 'Independent Session Scope')}
                          value={sessionScope}
                          onChange={value => {
                            setSavedNotice(undefined);
                            setSessionScope(value);
                          }}
                          options={reactionSessionScopeOptions}
                        />
                      </div>
                    </div>
                  </div>

                  {/* 目标消息范围、隐式定向与同群多机器人仲裁 */}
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
                          {targetScope === 'own_bot_messages'
                            ? L('仅当被贴表情的消息由本机器人自己发出时触发，忽略人类和其他机器人的消息。', 'Triggers only on messages sent by this bot itself.')
                            : L('支持对人类消息和本机器人消息贴表情触发（默认）。', 'Triggers on human messages and this bot\'s own messages (default).')}
                        </p>
                      </div>
                      <div className="w-full shrink-0 sm:w-[300px]">
                        <ReactionSegmented<LarkAvatarReactionTargetScope>
                          ariaLabel={L('目标消息范围', 'Target Message Scope')}
                          value={targetScope}
                          onChange={value => {
                            setSavedNotice(undefined);
                            setTargetScope(value);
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
                            '目标消息由某个机器人发出时，仅对应发送方机器人响应，其余机器人按 target_not_self 忽略，消除同群抢答。',
                            'When reacting to a bot-authored message, only that sending bot responds; others skip as target_not_self.'
                          )}
                        </p>
                      </div>
                      <Switch
                        size="small"
                        className="shrink-0"
                        aria-label={L('多机器人隐式定向', 'Implicit Bot Direction')}
                        checked={directed}
                        onChange={checked => {
                          setSavedNotice(undefined);
                          setDirected(checked);
                        }}
                      />
                    </div>

                    <div className="flex flex-col gap-2.5 border-t border-zinc-100 pt-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                      <div className="min-w-0">
                        <p className="text-[12.5px] font-medium text-zinc-900">
                          {L('同群多机器人仲裁', 'Same-Group Multi-Bot Arbitration')}
                        </p>
                        <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">
                          {multiBotMode === 'ask'
                            ? L('当同群多个机器人均命中同一条人类消息时，发轻量选择卡由你指定承接机器人。', 'When multiple bots match the same human message, sends one card to pick the bot.')
                            : L('同群多机器人同时命中时，按配置顺序由首位机器人确定性承接，其余忽略。', 'Highest-priority matching bot runs deterministically; others skip.')}
                        </p>
                      </div>
                      <div className="w-full shrink-0 sm:w-[300px]">
                        <ReactionSegmented<LarkAvatarReactionMultiBotMode>
                          ariaLabel={L('同群多机器人仲裁', 'Same-Group Multi-Bot Arbitration')}
                          value={multiBotMode}
                          onChange={value => {
                            setSavedNotice(undefined);
                            setMultiBotMode(value);
                          }}
                          options={reactionMultiBotOptions}
                        />
                      </div>
                    </div>
                  </div>

                  {/* 忽略机器人表情 */}
                  <div className="rounded-xl border border-zinc-200 px-3.5 py-3">
                    <div className="flex items-center justify-between gap-4">
                      <div className="min-w-0 flex-1">
                        <p className="text-[13px] font-medium text-zinc-900">
                          {L('忽略机器人添加的表情', 'Ignore Bot Reactions')}
                        </p>
                        <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">
                          {L(
                            '其他机器人/应用贴的表情不触发；系统自身添加的反馈表情始终排除。',
                            'Ignores reactions added by bots or apps; system ack reactions are always excluded.'
                          )}
                        </p>
                      </div>
                      <Switch
                        size="small"
                        className="shrink-0"
                        aria-label={L('忽略机器人添加的表情', 'Ignore Bot Reactions')}
                        checked={ignoreBots}
                        onChange={checked => {
                          setSavedNotice(undefined);
                          setIgnoreBots(checked);
                        }}
                      />
                    </div>
                  </div>
                </div>
              </SettingsDisclosureSection>

              {/* 批量复制到全部机器人内联确认条（禁止 window.confirm） */}
              {confirmApplyAll && bots.length > 1 && (
                <div
                  role="alertdialog"
                  aria-label={L('确认将规则应用到全部机器人', 'Confirm apply rules to all bots')}
                  data-testid="lark-reaction-apply-all-confirm"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-blue-200 bg-blue-50/80 px-3.5 py-2.5 text-[12px] text-blue-900"
                >
                  <span className="min-w-0 flex-1">
                    {L(
                      `确认将当前配置（${enabled ? '已开启' : '未开启'} · ${emojis.join(', ') || '无表情'} · ${reactionRouteOptions.find(o => o.value === route)?.label ?? route}）复制并覆盖应用到全部 ${bots.length} 个飞书机器人？`,
                      `Apply these rules (${enabled ? 'On' : 'Off'} · ${emojis.join(', ') || 'no emojis'} · ${reactionRouteOptions.find(o => o.value === route)?.label ?? route}) to all ${bots.length} Lark bots?`
                    )}
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setConfirmApplyAll(false)}
                      className="inline-flex min-h-[36px] items-center rounded-lg border border-blue-200 bg-white px-2.5 text-[11.5px] font-medium text-blue-800 hover:bg-blue-50 sm:min-h-0 sm:h-7"
                    >
                      {L('取消', 'Cancel')}
                    </button>
                    <button
                      type="button"
                      data-testid="lark-reaction-apply-all-confirm-btn"
                      disabled={applyToAllBots.isPending}
                      onClick={() => applyToAllBots.mutate()}
                      className="inline-flex min-h-[36px] items-center rounded-lg bg-blue-600 px-3 text-[11.5px] font-medium text-white hover:bg-blue-700 disabled:opacity-45 sm:min-h-0 sm:h-7"
                    >
                      {applyToAllBots.isPending ? L('应用中…', 'Applying…') : L('确认应用到全部', 'Confirm Apply All')}
                    </button>
                  </div>
                </div>
              )}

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

      {/* 单一统一保存栏（按机器人保存 + 多机器人批量应用动作） */}
      {bots.length > 0 && activeBot && (
        <div
          data-testid="lark-reaction-footer"
          className="shrink-0 border-t border-zinc-100 bg-white px-4 py-2.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6 sm:py-3"
        >
          <div className={embedded ? 'mx-auto max-w-3xl' : ''}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="hidden min-w-0 truncate text-[12px] text-zinc-400 sm:inline">
                {dirty
                  ? L(`「${activeBot.name || activeBot.appId}」有未保存的表情触发改动`, `Unsaved changes for "${activeBot.name || activeBot.appId}"`)
                  : L(`仅作用于「${activeBot.name || activeBot.appId}」· 机器人独立生效`, `Scoped to "${activeBot.name || activeBot.appId}" · Per-bot rule`)}
              </span>
              <div className="ml-auto flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2 sm:flex-none sm:gap-1.5">
                {bots.length > 1 && (
                  <button
                    type="button"
                    data-testid="lark-reaction-apply-all-btn"
                    disabled={saveBotTrigger.isPending || applyToAllBots.isPending}
                    onClick={() => setConfirmApplyAll(prev => !prev)}
                    className="ui-press inline-flex h-11 shrink-0 items-center gap-1 rounded-xl border border-zinc-200 bg-white px-3 text-[12.5px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-45 sm:h-auto sm:rounded-md sm:px-2.5 sm:py-1.5 sm:text-xs"
                  >
                    <Copy size={12} />
                    <span>{L('应用到全部机器人', 'Apply to All Bots')}</span>
                  </button>
                )}
                {dirty && (
                  <button
                    type="button"
                    data-testid="lark-reaction-discard-btn"
                    disabled={saveBotTrigger.isPending || applyToAllBots.isPending}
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
                  disabled={!dirty || saveBotTrigger.isPending || applyToAllBots.isPending}
                  onClick={() => {
                    if (enabled && emojis.length === 0) {
                      setEmojiValidationError(L('已开启表情触发，请至少选择 1 个触发表情后再保存。', 'Select at least 1 trigger emoji before saving.'));
                      focusInvalidField({ fieldId: 'reaction-trigger-emoji' });
                      return;
                    }
                    setEmojiValidationError(undefined);
                    saveBotTrigger.mutate();
                  }}
                  className="ui-press h-11 min-w-[96px] flex-1 rounded-xl bg-zinc-900 px-4 text-[14px] font-medium text-white hover:bg-zinc-700 active:scale-[.98] disabled:cursor-not-allowed disabled:opacity-35 sm:h-auto sm:min-w-20 sm:flex-none sm:rounded-md sm:px-3 sm:py-1.5 sm:text-xs"
                >
                  {saveBotTrigger.isPending ? L('保存中', 'Saving') : L('保存规则', 'Save Rules')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
