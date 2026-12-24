import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Switch } from 'antd';
import { formatLarkListeningDisabledCopy } from '@agent-dock/agent-dock-shared';
import {
  Activity,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Radio,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Wrench
} from 'lucide-react';
import { BotAvatar } from './AgentIcon';
import { api, type LarkAvatarReactionBotCoverage, type LarkConfig } from './api';
import { useCompanion } from './companion/useCompanion';
import { HoverTooltip } from './HoverTooltip';
import { useBi, useLocale } from './i18n';
import { reactionOutcomeLabel, reactionStateLabel } from './lark-avatar-reaction-diagnostics';
import { resolveBotReactionTriggerConfig } from './lark-config-form';
import { useSettingsDeepLink } from './settings/settings-context';
import {
  SettingsCard,
  SettingsEmptyOrErrorCard,
  SettingsSectionHeader,
  SettingsStatusPill
} from './settings/SettingsPrimitives';

const errorText = (error: unknown) => (error instanceof Error ? error.message : error ? String(error) : '');

const fullTime = (value: string) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? ''
    : date.toLocaleString([], { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
};

export interface LarkListenerPipelinePanelProps {
  larkConfig?: LarkConfig;
  larkConfigPending?: boolean;
  embedded?: boolean;
  onOpenBot(appId: string, step: 1 | 2, options?: { openDisplay?: boolean }): void;
  onOpenReactionTrigger(appId?: string): void;
}

/**
 * 独立的「飞书监听链路」面板（Issue #159）：
 * - 按机器人维度展示 WS 长连接状态、`im.message.reaction.created_v1` 与读消息权限、listening 开关、已入群数与群覆盖；
 * - 展示最近 reaction 事件与忽略/失败原因（复用 `lark-avatar-reaction-diagnostics.ts` 文案）；
 * - 提供一键恢复监听 / 开启表情回应 / 重新授权 / 跳转对应 bot 设置与表情触发规则；
 * - 与表情触发规则编辑完全解耦：改规则不影响看链路，看链路也不需要翻长表单。
 */
export function LarkListenerPipelinePanel({
  larkConfig,
  larkConfigPending = false,
  embedded = false,
  onOpenBot,
  onOpenReactionTrigger
}: LarkListenerPipelinePanelProps) {
  const L = useBi();
  const locale = useLocale();
  const qc = useQueryClient();
  const { inSettingsCenter, navigateDeep, onAdopt } = useSettingsDeepLink('lark');
  const companion = useCompanion();

  const diagnostics = useQuery({
    queryKey: ['lark-avatar-reaction-diagnostics'],
    queryFn: () => api.larkAvatarReactionDiagnostics(15),
    staleTime: 5_000,
    refetchInterval: 10_000,
    retry: false
  });
  const avatarConfig = useQuery({
    queryKey: ['lark-avatar-config'],
    queryFn: api.larkAvatarConfig
  });

  const [refreshState, setRefreshState] = useState<'idle' | 'refreshing' | 'done' | 'failed'>('idle');
  const [filterAppId, setFilterAppId] = useState<string>('all');
  const [expandedChats, setExpandedChats] = useState<Record<string, boolean>>({});
  const [actionNotice, setActionNotice] = useState<string>();
  const [pendingBotId, setPendingBotId] = useState<string | null>(null);
  const refreshTimer = useRef<number | null>(null);

  useEffect(() => () => {
    if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current);
  }, []);

  const invalidateAll = () => {
    void qc.invalidateQueries({ queryKey: ['lark-config'] });
    void qc.invalidateQueries({ queryKey: ['lark-avatar-reaction-diagnostics'] });
    void qc.invalidateQueries({ queryKey: ['lark-avatar-status'] });
  };

  const recoverBot = useMutation({
    mutationFn: (input: { appId: string; listening?: boolean; enableListening?: boolean; enableReactionResponse?: boolean }) =>
      api.recoverLarkBotListener(input.appId, {
        ...(input.listening !== undefined ? { listening: input.listening } : {}),
        ...(input.enableListening !== undefined ? { enableListening: input.enableListening } : {}),
        ...(input.enableReactionResponse !== undefined ? { enableReactionResponse: input.enableReactionResponse } : {})
      }),
    onMutate: vars => {
      setPendingBotId(vars.appId);
      setActionNotice(undefined);
    },
    onSuccess: (res, vars) => {
      qc.setQueryData(['lark-config'], res.config);
      const botName = res.config.bots.find(b => b.appId === vars.appId)?.name || vars.appId;
      if (vars.listening === false) {
        setActionNotice(L(`已暂停「${botName}」的长连接监听`, `Paused WebSocket listener for "${botName}"`));
      } else if (vars.enableReactionResponse) {
        setActionNotice(L(`已恢复「${botName}」监听并开启表情回应`, `Restored listener & enabled emoji reactions for "${botName}"`));
      } else {
        setActionNotice(L(`已恢复「${botName}」的长连接监听`, `Restored WebSocket listener for "${botName}"`));
      }
      invalidateAll();
    },
    onSettled: () => {
      setPendingBotId(null);
    }
  });

  const refreshNow = async () => {
    if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current);
    setRefreshState('refreshing');
    try {
      const [diagRes] = await Promise.all([
        diagnostics.refetch(),
        qc.invalidateQueries({ queryKey: ['lark-config'] })
      ]);
      setRefreshState(diagRes.isError ? 'failed' : 'done');
    } catch {
      setRefreshState('failed');
    }
    refreshTimer.current = window.setTimeout(() => {
      refreshTimer.current = null;
      setRefreshState('idle');
    }, 2_000);
  };

  const triggerAdoptMain = () => {
    if (onAdopt) {
      onAdopt();
    } else if (inSettingsCenter) {
      navigateDeep({ category: 'automation', section: 'assistant', fieldAnchor: 'assistant-main-session' });
    }
  };

  const bots = larkConfig?.bots ?? [];
  const listeningDisabled = Boolean(larkConfig?.listeningDisabled || diagnostics.data?.source?.listenerDisabled);
  const listeningDisabledSource = larkConfig?.listeningDisabledSource ?? diagnostics.data?.source?.listenerDisabledSource;
  const listeningDisabledCopy = formatLarkListeningDisabledCopy(listeningDisabledSource, locale);
  const coverageByAppId = useMemo(() => {
    const map = new Map<string, LarkAvatarReactionBotCoverage>();
    for (const item of diagnostics.data?.source?.bots ?? []) {
      map.set(item.appId, item);
    }
    return map;
  }, [diagnostics.data?.source?.bots]);

  const onlineCount = bots.filter(bot => {
    const cov = coverageByAppId.get(bot.appId);
    return cov ? cov.activeListening : bot.activeListening;
  }).length;
  const triggerEnabledCount = bots.filter(bot =>
    resolveBotReactionTriggerConfig(bot, avatarConfig.data?.config).enabled
  ).length;
  const issueCount = bots.filter(bot => {
    const cov = coverageByAppId.get(bot.appId);
    const triggerCfg = resolveBotReactionTriggerConfig(bot, avatarConfig.data?.config);
    const active = cov ? cov.activeListening : bot.activeListening;
    const reactionOk = bot.reactionResponseEnabled !== false;
    const permDenied = cov?.permissionState === 'permission_denied';
    return listeningDisabled || permDenied || (triggerCfg.enabled && (!bot.listening || !active || !reactionOk));
  }).length;

  const recentEvents = useMemo(() => {
    const raw = diagnostics.data?.recentEvents?.length
      ? diagnostics.data.recentEvents
      : diagnostics.data?.lastEvent
        ? [diagnostics.data.lastEvent]
        : [];
    if (filterAppId === 'all') return raw;
    return raw.filter(item =>
      item.appId === filterAppId || item.appAttempts?.some(attempt => attempt.appId === filterAppId)
    );
  }, [diagnostics.data?.recentEvents, diagnostics.data?.lastEvent, filterAppId]);

  const triggers = diagnostics.data?.triggers ?? [];
  const hasMainSession = Boolean(companion.adopted && companion.mainSession);
  const mainMissingForAnyBot = !hasMainSession && bots.some(bot => {
    const cfg = resolveBotReactionTriggerConfig(bot, avatarConfig.data?.config);
    return cfg.enabled && cfg.route === 'main';
  });

  const panelError = recoverBot.error ?? diagnostics.error;

  return (
    <div data-testid="lark-listener-pipeline-panel" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 sm:px-6 sm:py-5">
        <div
          data-settings-field="lark-listener-pipeline"
          className={embedded ? 'mx-auto max-w-3xl space-y-3.5' : 'space-y-3.5'}
        >
          {/* 顶部总览与刷新控制 */}
          <SettingsCard data-testid="lark-listener-pipeline-header">
            <SettingsSectionHeader
              icon={Radio}
              title={L('飞书监听链路与事件诊断', 'Lark Listener Pipeline & Diagnostics')}
              description={L(
                '独立查看每个飞书机器人的 WS 长连接、事件订阅与读消息权限、已入群覆盖范围及最近表情事件，与触发规则编辑互不干扰。',
                'Monitor each Lark Bot\'s WebSocket connection, event & read-message permissions, joined chat coverage, and recent reaction events independently from trigger rules.'
              )}
              badge={
                <div className="flex flex-wrap items-center gap-1.5">
                  <SettingsStatusPill
                    tone={listeningDisabled || (bots.length > 0 && onlineCount === 0) ? 'error' : issueCount > 0 ? 'warn' : 'ok'}
                    dot
                    size="xs"
                  >
                    {listeningDisabled
                      ? L('实例已禁用监听', 'Listener Disabled')
                      : L(`${onlineCount}/${bots.length} 在线`, `${onlineCount}/${bots.length} Online`)}
                  </SettingsStatusPill>
                  {triggerEnabledCount > 0 && (
                    <SettingsStatusPill tone="neutral" size="xs">
                      {L(`${triggerEnabledCount} 个已启表情触发`, `${triggerEnabledCount} trigger active`)}
                    </SettingsStatusPill>
                  )}
                  <HoverTooltip
                    content={
                      refreshState === 'failed'
                        ? L(
                            `刷新失败：${errorText(diagnostics.error) || '请稍后重试'}`,
                            `Refresh failed: ${errorText(diagnostics.error) || 'Please try again'}`
                          )
                        : diagnostics.dataUpdatedAt
                          ? L(
                              `上次更新 ${fullTime(new Date(diagnostics.dataUpdatedAt).toISOString())}`,
                              `Updated ${fullTime(new Date(diagnostics.dataUpdatedAt).toISOString())}`
                            )
                          : L('刷新监听链路状态与诊断', 'Refresh listener health & diagnostics')
                    }
                  >
                    <button
                      type="button"
                      data-testid="lark-refresh-diagnostics-btn"
                      onClick={() => void refreshNow()}
                      disabled={refreshState === 'refreshing'}
                      className={`inline-flex min-h-[36px] shrink-0 items-center justify-center gap-1.5 rounded-xl border border-zinc-200 bg-white px-2.5 text-[11.5px] font-medium transition-colors disabled:opacity-45 sm:min-h-0 sm:h-7 sm:rounded-lg sm:text-[11px] ${
                        refreshState === 'failed'
                          ? 'text-red-600 hover:bg-red-50'
                          : 'text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900'
                      }`}
                    >
                      <RefreshCw size={12} className={refreshState === 'refreshing' ? 'animate-spin' : ''} />
                      <span>
                        {refreshState === 'refreshing'
                          ? L('刷新中', 'Refreshing')
                          : refreshState === 'failed'
                            ? L('刷新失败', 'Failed')
                            : refreshState === 'done'
                              ? L('已刷新', 'Refreshed')
                              : L('刷新', 'Refresh')}
                      </span>
                    </button>
                  </HoverTooltip>
                </div>
              }
            />

            {listeningDisabled && (
              <div className="mt-3" data-testid="lark-listener-disabled-banner">
                <SettingsEmptyOrErrorCard
                  kind="error"
                  compact
                  title={L('当前实例已关闭机器人事件监听', 'Bot Event Listener Disabled on Instance')}
                  description={listeningDisabledCopy.pipelineBannerDescription}
                />
              </div>
            )}

            {mainMissingForAnyBot && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50/70 px-3.5 py-2.5">
                <div className="min-w-0 flex-1">
                  <p className="text-[12px] font-medium text-amber-900">
                    {L('有机器人的表情触发指向「主会话」，但尚未认领主会话', 'A bot routes emoji triggers to Main Session, which is not adopted')}
                  </p>
                  <p className="mt-0.5 text-[11px] leading-4 text-amber-800">
                    {L(
                      '认领主会话后即可自动汇入；或前往对应机器人的表情触发规则改为「独立轮次 / 先询问」。',
                      'Adopt a Main Session to dispatch there, or switch that bot\'s trigger route to Independent / Ask.'
                    )}
                  </p>
                </div>
                <button
                  type="button"
                  data-testid="diag-fix-adopt-main-btn"
                  onClick={triggerAdoptMain}
                  className="inline-flex min-h-[40px] shrink-0 items-center gap-1 rounded-lg border border-amber-300 bg-white px-2.5 text-[11.5px] font-semibold text-amber-900 hover:bg-amber-50 sm:min-h-0 sm:h-7 sm:text-[11px]"
                >
                  <span>{L('去认领主会话', 'Adopt Main Session')}</span>
                  <ChevronRight size={11} />
                </button>
              </div>
            )}

            {actionNotice && (
              <div
                role="status"
                data-testid="lark-listener-action-notice"
                className="mt-3 flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-[12px] font-medium text-emerald-800"
              >
                <CheckCircle2 size={14} className="shrink-0 text-emerald-600" />
                <span>{actionNotice}</span>
              </div>
            )}

            {panelError && (
              <div
                role="alert"
                className="mt-3 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-[12px] text-red-700"
              >
                {errorText(panelError)}
              </div>
            )}
          </SettingsCard>

          {/* 按机器人维度的监听链路卡片列表 */}
          {larkConfigPending ? (
            <div className="space-y-2.5">
              <div className="h-24 ui-skeleton rounded-xl bg-zinc-100" />
              <div className="h-24 ui-skeleton rounded-xl bg-zinc-100" />
            </div>
          ) : bots.length === 0 ? (
            <SettingsEmptyOrErrorCard
              kind="empty"
              title={L('尚未配置本机飞书机器人', 'No Lark Bots Configured Yet')}
              description={L(
                '添加并开启至少一个飞书机器人后，这里会实时展示它的 WS 长连接、事件订阅权限、入群覆盖与最近表情事件。',
                'Add a Lark Bot first to monitor its WebSocket connection, reaction event permissions, group coverage, and recent events here.'
              )}
              actionLabel={L('添加飞书机器人', 'Add Lark Bot')}
              onAction={() => onOpenBot('', 1)}
            />
          ) : (
            <div className="space-y-2.5" data-testid="diag-bot-coverage-list">
              {bots.map(bot => {
                const cov = coverageByAppId.get(bot.appId);
                const triggerCfg = resolveBotReactionTriggerConfig(bot, avatarConfig.data?.config);
                const wsState = cov?.wsState ?? (
                  listeningDisabled
                    ? 'disabled'
                    : bot.activeListening
                      ? 'online'
                      : bot.listening
                        ? 'connecting'
                        : 'offline'
                );
                const reactionRespOn = bot.reactionResponseEnabled !== false;
                const permissionState = cov?.permissionState ?? (
                  cov?.chatListError && /permission|forbidden|403|99991672|99991663|no_permission/i.test(cov.chatListError)
                    ? 'permission_denied'
                    : wsState === 'online' && reactionRespOn && typeof cov?.chatCount === 'number'
                      ? 'ready'
                      : 'unknown'
                );
                const needsRecover = !listeningDisabled && (!bot.listening || wsState !== 'online' || !reactionRespOn);
                const isRecovering = pendingBotId === bot.appId && recoverBot.isPending;
                const chats = cov?.chats ?? [];
                const chatsOpen = expandedChats[bot.appId] === true;
                const botLastEvent = cov?.lastEvent;
                const consoleAuthUrl = `https://open.larkoffice.com/app/${encodeURIComponent(bot.appId)}/auth`;

                return (
                  <SettingsCard
                    key={bot.appId}
                    padding="sm"
                    data-testid={`lark-listener-bot-card-${bot.appId}`}
                    className="space-y-2.5"
                  >
                    {/* 第一行：机器人身份 + WS 状态 + listening 开关 */}
                    <div className="flex flex-wrap items-start justify-between gap-2.5">
                      <div className="flex min-w-0 flex-1 items-center gap-2.5">
                        {bot.avatarUrl ? (
                          <BotAvatar url={bot.avatarUrl} size={20} className="h-9 w-9 shrink-0 rounded-lg border border-zinc-200 bg-white object-cover" />
                        ) : (
                          <div className="grid h-9 w-9 shrink-0 place-items-center rounded-lg border border-zinc-200 bg-zinc-50 text-zinc-500">
                            <Bot size={16} />
                          </div>
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-[13px] font-semibold text-zinc-900">
                              {bot.name || bot.appId}
                            </span>
                            <SettingsStatusPill
                              tone={wsState === 'online' ? 'ok' : wsState === 'connecting' ? 'warn' : 'error'}
                              dot
                              size="xs"
                            >
                              {wsState === 'online'
                                ? L('WS 在线', 'WS Online')
                                : wsState === 'connecting'
                                  ? L('连接中', 'Connecting')
                                  : wsState === 'disabled'
                                    ? L('实例禁用', 'Disabled')
                                    : L('未监听', 'Offline')}
                            </SettingsStatusPill>
                            <SettingsStatusPill
                              tone={triggerCfg.enabled ? 'ok' : 'neutral'}
                              size="xs"
                            >
                              {triggerCfg.enabled
                                ? L(
                                    `触发开${triggerCfg.emojis.length ? ` · ${triggerCfg.emojis.slice(0, 3).join(', ')}${triggerCfg.emojis.length > 3 ? '…' : ''}` : ''}`,
                                    `Trigger On${triggerCfg.emojis.length ? ` · ${triggerCfg.emojis.slice(0, 3).join(', ')}${triggerCfg.emojis.length > 3 ? '…' : ''}` : ''}`
                                  )
                                : L('触发关', 'Trigger Off')}
                            </SettingsStatusPill>
                          </div>
                          <div className="mt-0.5 truncate font-mono text-[10.5px] text-zinc-400">
                            {bot.appId}
                          </div>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-2">
                        <span className="text-[11px] text-zinc-500">{L('监听', 'Listen')}</span>
                        <Switch
                          className="shrink-0"
                          size="small"
                          disabled={listeningDisabled || isRecovering}
                          aria-label={L(`切换 ${bot.name || bot.appId} 监听状态`, `Toggle listening for ${bot.name || bot.appId}`)}
                          checked={bot.listening}
                          onChange={checked => {
                            recoverBot.mutate({ appId: bot.appId, listening: checked });
                          }}
                        />
                      </div>
                    </div>

                    {/* 第二行：权限与订阅 + 表情回应 + 覆盖群数 */}
                    <div className="grid grid-cols-1 gap-2 rounded-lg border border-zinc-200/80 bg-zinc-50/70 px-3 py-2 text-[11px] sm:grid-cols-3">
                      <div className="min-w-0">
                        <div className="text-[10.5px] text-zinc-400">
                          {L('事件与读消息权限', 'Reaction & Read Scope')}
                        </div>
                        <div
                          className={`mt-0.5 flex items-center gap-1 font-medium ${
                            permissionState === 'permission_denied'
                              ? 'text-red-700'
                              : permissionState === 'ready'
                                ? 'text-emerald-700'
                                : 'text-zinc-600'
                          }`}
                        >
                          {permissionState === 'permission_denied' && <ShieldAlert size={12} className="shrink-0" />}
                          <span className="truncate">
                            {permissionState === 'permission_denied'
                              ? L('权限不足（需重新授权）', 'Permission denied')
                              : permissionState === 'ready'
                                ? L('就绪（含 reaction 通道）', 'Ready (reaction channel)')
                                : L('需确认订阅 reaction 事件', 'Verify reaction subscription')}
                          </span>
                        </div>
                      </div>

                      <div className="min-w-0">
                        <div className="text-[10.5px] text-zinc-400">
                          {L('入站表情回应开关', 'Inbound Reaction Switch')}
                        </div>
                        <div className={`mt-0.5 font-medium ${reactionRespOn ? 'text-emerald-700' : 'text-amber-700'}`}>
                          {reactionRespOn
                            ? L('已开启（接收表情事件）', 'Enabled (receiving reactions)')
                            : L('已关闭（事件会被忽略）', 'Off (events ignored)')}
                        </div>
                      </div>

                      <div className="min-w-0">
                        <div className="text-[10.5px] text-zinc-400">
                          {L('已入群 / 监听范围', 'Joined Chats Scope')}
                        </div>
                        <div className="mt-0.5 flex items-center gap-1.5 font-medium text-zinc-800">
                          <span className="truncate">
                            {typeof cov?.chatCount === 'number'
                              ? L(`已入 ${cov.chatCount} 个群聊`, `${cov.chatCount} joined chat(s)`)
                              : cov?.chatListError
                                ? L('群列表读取受限', 'Chat list restricted')
                                : wsState === 'online'
                                  ? L('等待刷新群列表', 'Refresh to inspect')
                                  : L('离线未探测', 'Offline')}
                          </span>
                          {chats.length > 0 && (
                            <button
                              type="button"
                              onClick={() => setExpandedChats(prev => ({ ...prev, [bot.appId]: !prev[bot.appId] }))}
                              className="inline-flex shrink-0 items-center gap-0.5 text-[10.5px] font-medium text-accent hover:underline"
                            >
                              <span>{chatsOpen ? L('收起', 'Hide') : L('查看', 'List')}</span>
                              <ChevronDown size={11} className={`transition-transform ${chatsOpen ? 'rotate-180' : ''}`} />
                            </button>
                          )}
                        </div>
                      </div>
                    </div>

                    {cov?.chatListError && (
                      <p className="rounded-lg border border-amber-200/80 bg-amber-50/70 px-2.5 py-1.5 text-[11px] leading-4 text-amber-800">
                        {L('群列表探测提示：', 'Chat probe note: ')}
                        {cov.chatListError}
                      </p>
                    )}

                    {chatsOpen && chats.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 rounded-lg border border-zinc-200/70 bg-white px-2.5 py-2">
                        {chats.slice(0, 20).map(chat => (
                          <span
                            key={chat.chatId}
                            className="inline-flex max-w-[200px] items-center rounded-md border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[10.5px] text-zinc-700"
                          >
                            <span className="truncate">{chat.name || chat.chatId}</span>
                          </span>
                        ))}
                        {chats.length > 20 && (
                          <span className="inline-flex items-center px-1.5 text-[10.5px] text-zinc-400">
                            {L(`另有 ${chats.length - 20} 个群`, `+${chats.length - 20} more`)}
                          </span>
                        )}
                      </div>
                    )}

                    {botLastEvent && (
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-200/70 bg-white px-3 py-1.5 text-[11px]">
                        <span className="min-w-0 flex-1 truncate text-zinc-700">
                          <span className="font-medium text-zinc-900">{L('最近事件：', 'Last event: ')}</span>
                          <span>{reactionOutcomeLabel(botLastEvent.outcome, locale)}</span>
                          <span className="ml-1.5 font-mono text-[10px] text-zinc-400">
                            {botLastEvent.emojiType} · {botLastEvent.messageId}
                          </span>
                        </span>
                        <span className="shrink-0 text-[10px] text-zinc-400">{fullTime(botLastEvent.at)}</span>
                      </div>
                    )}

                    {/* 操作条：一键恢复监听 / 重新授权 / 编辑触发规则 / 跳转机器人设置 */}
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      {needsRecover && (
                        <button
                          type="button"
                          data-testid={`lark-listener-recover-${bot.appId}`}
                          disabled={isRecovering}
                          onClick={() =>
                            recoverBot.mutate({
                              appId: bot.appId,
                              enableListening: true,
                              enableReactionResponse: !reactionRespOn
                            })
                          }
                          className="ui-press inline-flex min-h-[40px] items-center gap-1 rounded-xl bg-zinc-900 px-3 text-[12px] font-medium text-white hover:bg-zinc-700 disabled:opacity-45 sm:min-h-0 sm:h-7 sm:rounded-lg sm:px-2.5 sm:text-[11px]"
                        >
                          <RefreshCw size={11} className={isRecovering ? 'animate-spin' : ''} />
                          <span>
                            {isRecovering
                              ? L('恢复中…', 'Recovering…')
                              : !reactionRespOn
                                ? L('一键恢复监听与表情回应', 'Restore Listener & Reactions')
                                : L('一键恢复监听', 'Restore Listener')}
                          </span>
                        </button>
                      )}
                      <button
                        type="button"
                        data-testid={`lark-listener-open-rules-${bot.appId}`}
                        onClick={() => onOpenReactionTrigger(bot.appId)}
                        className="inline-flex min-h-[40px] items-center gap-1 rounded-xl border border-zinc-200 bg-white px-2.5 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50 hover:text-zinc-900 sm:min-h-0 sm:h-7 sm:rounded-lg sm:px-2.5 sm:text-[11px]"
                      >
                        <Sparkles size={11} className="text-accent" />
                        <span>{L('配置表情规则', 'Emoji Rules')}</span>
                      </button>
                      <button
                        type="button"
                        data-testid={`lark-listener-open-bot-${bot.appId}`}
                        onClick={() => onOpenBot(bot.appId, 1, { openDisplay: !reactionRespOn })}
                        className="inline-flex min-h-[40px] items-center gap-1 rounded-xl border border-zinc-200 bg-white px-2.5 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50 hover:text-zinc-900 sm:min-h-0 sm:h-7 sm:rounded-lg sm:px-2.5 sm:text-[11px]"
                      >
                        <Wrench size={11} />
                        <span>{L('机器人设置', 'Bot Settings')}</span>
                      </button>
                      <a
                        href={consoleAuthUrl}
                        target="_blank"
                        rel="noreferrer"
                        data-testid={`lark-listener-reauth-${bot.appId}`}
                        className={`inline-flex min-h-[40px] items-center gap-1 rounded-xl border px-2.5 text-[12px] font-medium transition-colors sm:min-h-0 sm:h-7 sm:rounded-lg sm:px-2.5 sm:text-[11px] ${
                          permissionState === 'permission_denied'
                            ? 'border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100/70'
                            : 'border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900'
                        }`}
                      >
                        <span>{L('重新授权 / 订阅检查', 'Re-authorize / Events')}</span>
                        <ExternalLink size={11} />
                      </a>
                    </div>
                  </SettingsCard>
                );
              })}
            </div>
          )}

          {/* 最近 reaction 事件与忽略原因 + 持久化触发账本 */}
          <SettingsCard data-testid="lark-listener-recent-events">
            <SettingsSectionHeader
              icon={Activity}
              title={L('最近表情事件与触发账本', 'Recent Reaction Events & Ledger')}
              description={L(
                '即使事件被跳过（如未开启、表情不匹配、白名单拦截或权限不足），也会记录具体原因便于排障。',
                'Shows both dispatched turns and ignored/failed events (disabled, mismatch, allowlist, or permission errors) for fast diagnosis.'
              )}
            />

            {/* 自定义机器人筛选胶囊（禁止原生 select 控件） */}
            {bots.length > 1 && (
              <div className="mb-3 flex flex-wrap items-center gap-1.5" role="group" aria-label={L('按机器人筛选事件', 'Filter events by bot')}>
                <button
                  type="button"
                  aria-pressed={filterAppId === 'all'}
                  onClick={() => setFilterAppId('all')}
                  className={`inline-flex min-h-[34px] items-center rounded-lg border px-2.5 text-[11.5px] font-medium transition-colors sm:min-h-0 sm:h-7 sm:text-[11px] ${
                    filterAppId === 'all'
                      ? 'border-zinc-900 bg-zinc-900 text-white'
                      : 'border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50'
                  }`}
                >
                  {L('全部机器人', 'All Bots')}
                </button>
                {bots.map(bot => (
                  <button
                    key={bot.appId}
                    type="button"
                    aria-pressed={filterAppId === bot.appId}
                    onClick={() => setFilterAppId(bot.appId)}
                    className={`inline-flex min-h-[34px] max-w-[180px] items-center rounded-lg border px-2.5 text-[11.5px] font-medium transition-colors sm:min-h-0 sm:h-7 sm:text-[11px] ${
                      filterAppId === bot.appId
                        ? 'border-zinc-900 bg-zinc-900 text-white'
                        : 'border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50'
                    }`}
                  >
                    <span className="truncate">{bot.name || bot.appId}</span>
                  </button>
                ))}
              </div>
            )}

            <div className="space-y-2">
              {recentEvents.length > 0 ? (
                recentEvents.slice(0, 6).map(event => (
                  <div
                    key={`${event.messageId}:${event.emojiType}:${event.at}`}
                    className="rounded-xl border border-zinc-200 bg-white px-3.5 py-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[12px] font-medium text-zinc-900">
                        {reactionOutcomeLabel(event.outcome, locale)}
                      </span>
                      <div className="flex items-center gap-1.5">
                        {event.outcome === 'failed:no_main_session' && (
                          <button
                            type="button"
                            onClick={triggerAdoptMain}
                            className="inline-flex h-6 items-center gap-0.5 rounded-md border border-zinc-200 bg-zinc-50 px-2 text-[10.5px] font-medium text-zinc-800 hover:bg-zinc-100"
                          >
                            <span>{L('去认领主会话', 'Adopt Main')}</span>
                            <ChevronRight size={10} />
                          </button>
                        )}
                        <span className="text-[10px] text-zinc-400">{fullTime(event.at)}</span>
                      </div>
                    </div>
                    <p className="mt-1 break-all font-mono text-[10px] leading-4 text-zinc-500">
                      {event.emojiType} · {event.operatorType ?? 'unknown'}/{event.operatorId ?? '?'} · {event.messageId}
                      {event.botName || event.appId ? ` · ${event.botName || event.appId}` : ''}
                    </p>
                    {event.detail && (
                      <p className="mt-1 break-words text-[10.5px] leading-4 text-amber-700">
                        {L('说明：', 'Detail: ')}
                        {event.detail}
                      </p>
                    )}
                    {(event.appAttempts?.length ?? 0) > 1 && (
                      <div className="mt-2 space-y-1 border-t border-zinc-100 pt-1.5" data-testid="diag-app-attempts">
                        <div className="text-[10px] font-medium text-zinc-500">
                          {L('同群各机器人判定明细', 'Per-Bot Evaluation')}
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
                ))
              ) : (
                <div className="rounded-xl border border-dashed border-zinc-200 bg-zinc-50/60 px-3.5 py-3 text-[11.5px] leading-5 text-zinc-500">
                  {triggers.length > 0
                    ? L(
                        '本次进程启动后尚未收到新的 reaction 事件；下方展示持久化触发账本。',
                        'No new reaction events since startup; persisted trigger ledger is shown below.'
                      )
                    : L('尚未收到 reaction 事件。', 'No reaction events received yet.')}{' '}
                  {L(
                    '若已在飞书贴表情但无响应，请确认对应机器人已入群、在飞书后台订阅了 ',
                    'If reactions in Lark are not arriving, confirm the bot is in the chat, subscribed to '
                  )}
                  <code className="rounded bg-zinc-100 px-1 font-mono text-[10px]">
                    im.message.reaction.created_v1
                  </code>
                  {L(' 且开启了监听与「表情回应」。', ', and has listening & Emoji Reactions enabled.')}
                </div>
              )}

              {triggers.length > 0 && (
                <div className="overflow-hidden rounded-xl border border-zinc-200 bg-white">
                  <div className="overflow-x-auto">
                    <table className="w-full border-collapse text-left text-[11px]">
                      <thead>
                        <tr className="border-b border-zinc-200/80 bg-zinc-50/80 text-[11px] font-medium text-zinc-500">
                          <th className="whitespace-nowrap px-3 py-2 font-medium">{L('表情 · 路由', 'Emoji · Route')}</th>
                          <th className="px-3 py-2 font-medium">{L('消息与说明', 'Message & Details')}</th>
                          <th className="whitespace-nowrap px-3 py-2 text-right font-medium">{L('状态', 'Status')}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-zinc-100">
                        {triggers.slice(0, 6).map(trigger => (
                          <tr key={trigger.key} className="transition-colors hover:bg-zinc-50/80">
                            <td className="whitespace-nowrap px-3 py-2 align-middle">
                              <div className="font-medium text-zinc-800">{trigger.emoji}</div>
                              <div className="text-[10px] text-zinc-400">
                                {trigger.route} · {trigger.operatorType ?? 'unknown'}
                              </div>
                            </td>
                            <td className="max-w-[320px] px-3 py-2 align-middle">
                              <div className="truncate font-mono text-[10px] text-zinc-600">{trigger.messageId}</div>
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
          </SettingsCard>
        </div>
      </div>
    </div>
  );
}
