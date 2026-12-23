import { resolveLarkReactionTriggerEmojis } from '@agent-dock/agent-dock-shared';
import { useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  Bell,
  Check,
  CheckCircle2,
  ChevronRight,
  Cpu,
  ExternalLink,
  PawPrint,
  RotateCcw,
  ShieldCheck,
  Sparkles
} from 'lucide-react';
import type {
  Agent,
  ExecutionEngineOverview,
  LarkAvatarConfigRecord,
  LarkAvatarStatus,
  LarkConfig,
  LlmEndpointState,
  NotificationConfigState,
  SideChatConfigState,
  TaskRecoveryConfig
} from '../api';
import { Disclosure } from '../Disclosure';
import { useBi, useLocale } from '../i18n';
import { describeLarkAvatarConnection } from '../lark-avatar-status';
import { LarkIcon } from '../LarkIcon';
import { Spinner } from '../Loaders';
import { useLocalNotificationPrefs } from '../notifications-local';
import type { SettingsDeepLinkTarget } from './settings-context';
import {
  getEnabledLarkBots,
  type SettingsHealthAction,
  type SettingsHealthReport
} from './settings-health';
import {
  applySettingsPreset,
  getSettingsPresets,
  previewSettingsPreset,
  readSettingsPresetUndo,
  undoSettingsPreset,
  type SettingsPresetContext,
  type SettingsPresetId,
  type SettingsPresetNotice,
  type SettingsPresetUndoRecord
} from './settings-presets';
import {
  SettingsCard,
  SettingsEmptyOrErrorCard,
  SettingsStatusPill
} from './SettingsPrimitives';

export interface SettingsOverviewPanelProps {
  webDenied: boolean;
  agents: readonly Agent[];
  mainSessionId?: string;
  larkConfig?: LarkConfig;
  larkAvatarConfig?: LarkAvatarConfigRecord | null;
  larkAvatarStatus?: LarkAvatarStatus;
  larkRegexEnabledCount?: number;
  engineOverview?: ExecutionEngineOverview;
  llm?: LlmEndpointState;
  notifications?: NotificationConfigState;
  taskRecovery?: TaskRecoveryConfig;
  sideChat?: SideChatConfigState;
  schedulesEnabledCount?: number;
  healthReport: SettingsHealthReport;
  onNavigateDeep: (target: SettingsDeepLinkTarget) => void;
  onAdopt: () => void;
  onOpenMain: () => void;
  onPresetMutated?: () => void;
}

export function SettingsOverviewPanel({
  webDenied,
  agents,
  mainSessionId,
  larkConfig,
  larkAvatarConfig,
  larkAvatarStatus,
  larkRegexEnabledCount = 0,
  engineOverview,
  llm,
  notifications,
  taskRecovery,
  sideChat,
  schedulesEnabledCount = 0,
  healthReport,
  onNavigateDeep,
  onAdopt,
  onOpenMain,
  onPresetMutated
}: SettingsOverviewPanelProps) {
  const locale = useLocale();
  const L = useBi();
  const [localNotifPrefs] = useLocalNotificationPrefs();

  const [showAllChecks, setShowAllChecks] = useState(false);
  const [previewingPresetId, setPreviewingPresetId] = useState<SettingsPresetId | null>(null);
  const [applyingPresetId, setApplyingPresetId] = useState<SettingsPresetId | null>(null);
  const [undoing, setUndoing] = useState(false);
  const [undoRecord, setUndoRecord] = useState<SettingsPresetUndoRecord | null>(() => readSettingsPresetUndo());
  const [presetFeedback, setPresetFeedback] = useState<{
    tone: 'ok' | 'error';
    message: string;
    notices?: SettingsPresetNotice[];
  } | null>(null);

  const presetCtx = useMemo<SettingsPresetContext>(
    () => ({
      mainSessionId: mainSessionId ?? null,
      larkConfig: larkConfig ?? null,
      larkAvatarConfig: larkAvatarConfig ?? null,
      larkAvatarStatus: larkAvatarStatus ?? null,
      notifications: notifications ?? null,
      localNotifications: localNotifPrefs,
      taskRecovery: taskRecovery ?? null,
      sideChat: sideChat ?? null
    }),
    [mainSessionId, larkConfig, larkAvatarConfig, larkAvatarStatus, notifications, localNotifPrefs, taskRecovery, sideChat]
  );

  const presets = useMemo(() => getSettingsPresets(locale), [locale]);
  const presetPreviews = useMemo(
    () =>
      Object.fromEntries(
        presets.map(preset => [preset.id, previewSettingsPreset(preset.id, presetCtx, locale)])
      ) as Record<SettingsPresetId, ReturnType<typeof previewSettingsPreset>>,
    [presets, presetCtx, locale]
  );

  const runHealthAction = (action: SettingsHealthAction) => {
    if (action.kind === 'adopt-main') {
      onAdopt();
      return;
    }
    if (action.target) {
      onNavigateDeep(action.target);
    }
  };

  const handleApplyPreset = async (presetId: SettingsPresetId) => {
    if (applyingPresetId || undoing || webDenied) return;
    setApplyingPresetId(presetId);
    setPresetFeedback(null);
    try {
      const result = await applySettingsPreset(presetId, presetCtx, { locale });
      setUndoRecord(result.undoRecord);
      setPreviewingPresetId(null);
      const name = locale === 'en-US' ? result.undoRecord.presetNameBi[1] : result.undoRecord.presetNameBi[0];
      setPresetFeedback({
        tone: 'ok',
        message: L(`已应用「${name}」，所有改动随时可一键撤销。`, `Applied "${name}". You can undo and restore anytime.`),
        notices: result.postNotices
      });
      onPresetMutated?.();
    } catch (err) {
      setPresetFeedback({
        tone: 'error',
        message:
          err instanceof Error && err.message
            ? err.message
            : L('应用预设失败，请检查服务连接后重试。', 'Failed to apply preset. Check daemon connection and retry.')
      });
    } finally {
      setApplyingPresetId(null);
    }
  };

  const handleUndoPreset = async () => {
    if (!undoRecord || undoing || applyingPresetId || webDenied) return;
    setUndoing(true);
    setPresetFeedback(null);
    try {
      const name = locale === 'en-US' ? undoRecord.presetNameBi[1] : undoRecord.presetNameBi[0];
      await undoSettingsPreset(undoRecord);
      setUndoRecord(null);
      setPresetFeedback({
        tone: 'ok',
        message: L(`已撤销「${name}」并还原应用前配置。`, `Undid "${name}" and restored previous configuration.`)
      });
      onPresetMutated?.();
    } catch (err) {
      setPresetFeedback({
        tone: 'error',
        message:
          err instanceof Error && err.message
            ? err.message
            : L('撤销还原失败，请稍后重试。', 'Failed to restore previous configuration. Please retry.')
      });
    } finally {
      setUndoing(false);
    }
  };

  // ==================== 模块 B：当前生效总览派生摘要 ====================
  const activeAgents = agents.filter(agent => !agent.disabled);
  const overrideEngineCount = activeAgents.filter(
    agent => agent.engine && engineOverview && agent.engine !== engineOverview.settings.defaultEngine
  ).length;
  const defaultEngineLabel = engineOverview?.settings.defaultEngine === 'herder' ? 'Herdr' : 'Direct (ACPX)';

  const enabledBots = getEnabledLarkBots(larkConfig);
  const totalBots = larkConfig?.bots.length ?? 0;
  const avatarConn = describeLarkAvatarConnection(larkAvatarStatus, locale);
  const avatarConnected = avatarConn.isLiveConnected;
  const avatarCfg = larkAvatarConfig?.config;
  const avatarRouteText = avatarCfg
    ? avatarCfg.messageRoute === 'main'
      ? L('主会话', 'Main')
      : L('独立会话', 'Avatar')
    : L('未配置', 'Not set');
  const avatarForwardText = avatarCfg
    ? avatarCfg.replyForwardMode === 'all'
      ? L('转发过程', 'All text')
      : avatarCfg.replyForwardMode === 'none'
        ? L('仅本地', 'Local only')
        : L('仅发终稿', 'Final only')
    : '—';

  const recoveryModeLabel =
    taskRecovery?.mode === 'confirm'
      ? L('交互确认卡', 'Confirm card')
      : taskRecovery?.mode === 'off'
        ? L('已关闭', 'Off')
        : L('自动恢复', 'Auto recovery');

  const notifCfg = notifications?.config;
  const notifEnabled = notifCfg?.enabled ?? true;
  const activeEventLabels = [
    notifCfg?.events.completed !== false ? L('完成', 'Done') : null,
    notifCfg?.events.failed !== false ? L('失败', 'Failed') : null,
    notifCfg?.events.waitingApproval !== false ? L('待审批', 'Approval') : null
  ].filter((item): item is string => Boolean(item));

  const activePreview = previewingPresetId ? presetPreviews[previewingPresetId] : null;
  const undoPresetName = undoRecord
    ? locale === 'en-US'
      ? undoRecord.presetNameBi[1]
      : undoRecord.presetNameBi[0]
    : '';

  return (
    <div data-testid="settings-overview-panel" className="mx-auto max-w-3xl space-y-6">
      {/* ==================== 模块 A：前置依赖实时体检（克制单层容器，无套娃卡片） ==================== */}
      <section data-settings-field="overview-health-card" className="scroll-mt-4">
        {healthReport.status === 'healthy' ? (
          <div className="overflow-hidden rounded-xl border border-emerald-200/80 bg-emerald-50/40">
            <div className="flex flex-wrap items-center justify-between gap-2.5 px-4 py-3">
              <div className="flex min-w-0 items-center gap-2.5">
                <ShieldCheck size={16} className="shrink-0 text-emerald-600"/>
                <span className="truncate text-[13px] font-medium text-zinc-900">
                  {L('全部前置依赖已就绪', 'All prerequisites ready')}
                </span>
                <span className="text-[11.5px] tabular-nums text-emerald-700">
                  {`${healthReport.passedCount}/${healthReport.totalCount}`}
                </span>
              </div>
              <button
                type="button"
                aria-expanded={showAllChecks}
                data-testid="overview-health-toggle-details"
                onClick={() => setShowAllChecks(prev => !prev)}
                className="ui-press inline-flex min-h-[40px] shrink-0 items-center gap-1 rounded-lg px-2 text-[12px] font-medium text-emerald-700 hover:bg-emerald-100/60 sm:min-h-[28px]"
              >
                <span>{showAllChecks ? L('收起', 'Hide') : L(`全部 ${healthReport.totalCount} 项`, `All ${healthReport.totalCount}`)}</span>
                <ChevronRight
                  size={13}
                  className={`transition-transform duration-150 ${showAllChecks ? 'rotate-90' : ''}`}
                />
              </button>
            </div>

            <Disclosure open={showAllChecks}>
              <div className="grid grid-cols-1 gap-x-4 gap-y-1.5 border-t border-emerald-200/60 bg-white px-4 py-3 sm:grid-cols-2">
                {healthReport.checks.map(check => (
                  <div
                    key={check.id}
                    className="flex items-center justify-between gap-2 py-0.5 text-[12px]"
                  >
                    <span className="inline-flex min-w-0 items-center gap-1.5 text-zinc-800">
                      <CheckCircle2 size={13} className="shrink-0 text-emerald-600"/>
                      <span className="truncate">{check.label}</span>
                    </span>
                    <span className="shrink-0 truncate text-[11.5px] text-zinc-400">{check.summary}</span>
                  </div>
                ))}
              </div>
            </Disclosure>
          </div>
        ) : (
          <div
            className={`overflow-hidden rounded-xl border bg-white ${
              healthReport.status === 'blocker' ? 'border-red-200/90' : 'border-amber-200/90'
            }`}
          >
            <div
              className={`flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 ${
                healthReport.status === 'blocker' ? 'bg-red-50/55' : 'bg-amber-50/55'
              }`}
            >
              <div className="flex min-w-0 items-center gap-2">
                {healthReport.status === 'blocker' ? (
                  <AlertCircle size={14} className="shrink-0 text-red-600"/>
                ) : (
                  <AlertTriangle size={14} className="shrink-0 text-amber-700"/>
                )}
                <span className="text-[12.5px] font-semibold text-zinc-900">
                  {L('配置体检', 'Health Check')}
                </span>
                <span className="text-[11.5px] text-zinc-500">
                  {healthReport.blockers.length > 0
                    ? L(`${healthReport.blockers.length} 项阻塞`, `${healthReport.blockers.length} blocker(s)`)
                    : L(`${healthReport.warnings.length} 项建议补充`, `${healthReport.warnings.length} suggestion(s)`)}
                </span>
              </div>
              <button
                type="button"
                aria-expanded={showAllChecks}
                data-testid="overview-health-toggle-details"
                onClick={() => setShowAllChecks(prev => !prev)}
                className="ui-press inline-flex min-h-[40px] items-center gap-1 rounded-lg px-2 text-[11.5px] font-medium text-zinc-600 hover:bg-white/80 hover:text-zinc-900 sm:min-h-[26px]"
              >
                <span>{L(`全部 ${healthReport.totalCount} 项`, `All ${healthReport.totalCount}`)}</span>
                <ChevronRight
                  size={12}
                  className={`transition-transform duration-150 ${showAllChecks ? 'rotate-90' : ''}`}
                />
              </button>
            </div>

            <div className="divide-y divide-zinc-100">
              {healthReport.issues.map(issue => {
                const isBlocker = issue.severity === 'blocker';
                return (
                  <div
                    key={issue.id}
                    data-testid={`overview-health-issue-${issue.id}`}
                    className="flex flex-col gap-2.5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="text-[13px] font-medium text-zinc-900">{issue.title}</div>
                      <p className="mt-0.5 text-[12px] leading-[1.45] text-zinc-500">{issue.description}</p>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-1.5 sm:pl-3">
                      {issue.secondaryAction && (
                        <button
                          type="button"
                          data-testid={`overview-health-secondary-${issue.id}`}
                          onClick={() => runHealthAction(issue.secondaryAction!)}
                          className="ui-press inline-flex min-h-[40px] items-center justify-center rounded-lg border border-zinc-200 bg-white px-2.5 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50 hover:text-zinc-900 sm:min-h-[30px]"
                        >
                          {issue.secondaryAction.label}
                        </button>
                      )}
                      <button
                        type="button"
                        data-testid={`overview-health-primary-${issue.id}`}
                        onClick={() => runHealthAction(issue.primaryAction)}
                        className={`ui-press inline-flex min-h-[40px] items-center justify-center gap-1 rounded-lg px-3 text-[12px] font-medium sm:min-h-[30px] ${
                          isBlocker
                            ? 'bg-accent text-accent-fg hover:opacity-90'
                            : 'border border-zinc-200 bg-white text-zinc-800 hover:bg-zinc-50'
                        }`}
                      >
                        <span>{issue.primaryAction.label}</span>
                        <ArrowRight size={12}/>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            <Disclosure open={showAllChecks}>
              <div className="grid grid-cols-1 gap-x-4 gap-y-1.5 border-t border-zinc-100 bg-zinc-50/45 px-4 py-3 sm:grid-cols-2">
                {healthReport.checks.map(check => (
                  <div
                    key={check.id}
                    className="flex items-center justify-between gap-2 py-0.5 text-[12px]"
                  >
                    <span className="inline-flex min-w-0 items-center gap-1.5 text-zinc-700">
                      {check.status === 'ok' ? (
                        <CheckCircle2 size={13} className="shrink-0 text-emerald-600"/>
                      ) : check.status === 'blocker' ? (
                        <AlertCircle size={13} className="shrink-0 text-red-600"/>
                      ) : (
                        <AlertTriangle size={13} className="shrink-0 text-amber-600"/>
                      )}
                      <span className="truncate">{check.label}</span>
                    </span>
                    <span className="shrink-0 truncate text-[11.5px] text-zinc-400">{check.summary}</span>
                  </div>
                ))}
              </div>
            </Disclosure>
          </div>
        )}
      </section>

      {/* ==================== 模块 B：当前生效总览（极简 2×2 状态网格） ==================== */}
      <section data-settings-field="overview-effective-cards" className="scroll-mt-4 space-y-2.5">
        <div className="px-0.5 text-[12.5px] font-semibold text-zinc-700">
          {L('当前生效配置', 'Active Setup')}
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {/* 1. AI 大脑与引擎 */}
          <SettingsCard padding="sm" className="flex flex-col justify-between gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <Cpu size={14} className="shrink-0 text-zinc-400"/>
                <span className="truncate text-[13px] font-semibold text-zinc-900">
                  {L('大脑与引擎', 'Brain & Runtime')}
                </span>
              </div>
              <button
                type="button"
                aria-label={L('前往模型与运行引擎', 'Open Models & Engines')}
                onClick={() => onNavigateDeep({ category: 'models-engines' })}
                className="ui-press grid min-h-[40px] min-w-[40px] shrink-0 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800 sm:h-7 sm:w-7 sm:min-h-0 sm:min-w-0"
              >
                <ChevronRight size={14}/>
              </button>
            </div>

            <div className="space-y-1.5 text-[12px]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-500">{L('可用助手', 'Agents')}</span>
                <button
                  type="button"
                  onClick={() => onNavigateDeep({ category: 'agents' })}
                  className="truncate font-medium text-zinc-800 hover:text-accent"
                >
                  {activeAgents.length > 0
                    ? L(`${activeAgents.length} 个（${activeAgents[0]!.name} 等）`, `${activeAgents.length} (${activeAgents[0]!.name})`)
                    : L('0 个可用', '0 available')}
                </button>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-500">{L('执行引擎', 'Engine')}</span>
                <span className="truncate font-medium text-zinc-800">
                  {defaultEngineLabel}
                  {overrideEngineCount > 0
                    ? L(` · ${overrideEngineCount} 个覆写`, ` · ${overrideEngineCount} overridden`)
                    : ''}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-500">{L('AI 辅助 LLM', 'LLM Endpoint')}</span>
                <span className={`truncate font-medium ${llm?.configured ? 'text-emerald-700' : 'text-amber-700'}`}>
                  {llm?.configured ? llm.model || L('已配置', 'Configured') : L('未配置', 'Not set')}
                </span>
              </div>
            </div>
          </SettingsCard>

          {/* 2. 飞书与外部通道 */}
          <SettingsCard padding="sm" className="flex flex-col justify-between gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <LarkIcon size={14} className="shrink-0 text-zinc-400"/>
                <span className="truncate text-[13px] font-semibold text-zinc-900">
                  {L('飞书与通道', 'Lark & Channels')}
                </span>
              </div>
              <button
                type="button"
                aria-label={L('前往飞书机器人', 'Open Lark Bots')}
                onClick={() => onNavigateDeep({ category: 'lark' })}
                className="ui-press grid min-h-[40px] min-w-[40px] shrink-0 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800 sm:h-7 sm:w-7 sm:min-h-0 sm:min-w-0"
              >
                <ChevronRight size={14}/>
              </button>
            </div>

            <div className="space-y-1.5 text-[12px]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-500">{L('飞书机器人', 'Lark Bots')}</span>
                <span className={`font-medium ${enabledBots.length > 0 ? 'text-emerald-700' : 'text-zinc-500'}`}>
                  {enabledBots.length > 0
                    ? L(`${enabledBots.length} 在线`, `${enabledBots.length} online`)
                    : totalBots > 0
                      ? L(`${totalBots} 已配 · 未监听`, `${totalBots} idle`)
                      : L('未配置', 'None')}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-500">{L('表情触发', 'Emoji Trigger')}</span>
                <button
                  type="button"
                  data-testid="overview-reaction-trigger-link"
                  onClick={() => onNavigateDeep({ category: 'lark', subTab: 'reaction-trigger', fieldAnchor: 'reaction-trigger-enabled' })}
                  className={`truncate font-medium hover:text-accent ${(() => {
                    const bots = larkConfig?.bots ?? [];
                    const hasPerBot = bots.some(b => b.reactionTrigger !== undefined);
                    const activeTriggerBots = hasPerBot
                      ? bots.filter(b => b.reactionTrigger?.enabled)
                      : avatarCfg?.reactionTriggerEnabled
                        ? enabledBots
                        : [];
                    if (hasPerBot ? activeTriggerBots.length === 0 : !avatarCfg?.reactionTriggerEnabled) {
                      return 'text-zinc-500';
                    }
                    const readyCount = activeTriggerBots.filter(b => b.listening && !larkConfig?.listeningDisabled && b.reactionResponseEnabled !== false).length;
                    return readyCount > 0 ? 'text-emerald-700' : 'text-amber-700';
                  })()}`}
                >
                  {(() => {
                    const bots = larkConfig?.bots ?? [];
                    const hasPerBot = bots.some(b => b.reactionTrigger !== undefined);
                    if (hasPerBot) {
                      const activeTriggerBots = bots.filter(b => b.reactionTrigger?.enabled);
                      if (activeTriggerBots.length === 0) return L('未开启', 'Off');
                      const readyBots = activeTriggerBots.filter(b => b.listening && !larkConfig?.listeningDisabled && b.reactionResponseEnabled !== false);
                      if (readyBots.length === 0) return L('已开启 · 链路待恢复', 'On · Link offline');
                      const emojisText = [...new Set(activeTriggerBots.flatMap(b => b.reactionTrigger?.emojis ?? []))].slice(0, 3).join(', ');
                      return L(
                        `${activeTriggerBots.length} 个机器人${emojisText ? ` · ${emojisText}` : ''}`,
                        `${activeTriggerBots.length} bot(s)${emojisText ? ` · ${emojisText}` : ''}`
                      );
                    }
                    if (!avatarCfg?.reactionTriggerEnabled) return L('未开启', 'Off');
                    if (enabledBots.length === 0) return L('已开启 · 缺在线 Bot', 'On · No active bot');
                    const emojisText = resolveLarkReactionTriggerEmojis(avatarCfg).join(', ');
                    return L(`已开启${emojisText ? ` · ${emojisText}` : ''}`, `On${emojisText ? ` · ${emojisText}` : ''}`);
                  })()}
                </button>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-500">{L('AI 飞书分身', 'Lark Avatar')}</span>
                <button
                  type="button"
                  onClick={() => onNavigateDeep({ category: 'lark-avatar', subTab: 'settings' })}
                  className={`truncate font-medium hover:text-accent ${avatarConnected ? 'text-zinc-800' : avatarConn.overviewClass}`}
                >
                  {avatarConnected
                    ? `${avatarRouteText} → ${avatarForwardText}`
                    : avatarConn.overviewLabel}
                </button>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-500">{L('群自动触发', 'Regex Rules')}</span>
                <button
                  type="button"
                  onClick={() => onNavigateDeep({ category: 'lark-regex' })}
                  className="font-medium tabular-nums text-zinc-800 hover:text-accent"
                >
                  {L(`${larkRegexEnabledCount} 条启用`, `${larkRegexEnabledCount} enabled`)}
                </button>
              </div>
            </div>
          </SettingsCard>

          {/* 3. 主会话与自动化 */}
          <SettingsCard padding="sm" className="flex flex-col justify-between gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <PawPrint size={14} className="shrink-0 text-zinc-400"/>
                <span className="truncate text-[13px] font-semibold text-zinc-900">
                  {L('主会话与自动化', 'Main Session & Automation')}
                </span>
              </div>
              <button
                type="button"
                aria-label={L('前往主会话与托管策略', 'Open Main Session & Policies')}
                onClick={() => onNavigateDeep({ category: 'automation' })}
                className="ui-press grid min-h-[40px] min-w-[40px] shrink-0 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800 sm:h-7 sm:w-7 sm:min-h-0 sm:min-w-0"
              >
                <ChevronRight size={14}/>
              </button>
            </div>

            <div className="space-y-1.5 text-[12px]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-500">{L('主会话', 'Main Session')}</span>
                {mainSessionId ? (
                  <button
                    type="button"
                    onClick={onOpenMain}
                    className="inline-flex items-center gap-1 font-medium text-emerald-700 hover:underline"
                  >
                    <span>{L('已认领 · 打开', 'Active · Open')}</span>
                    <ExternalLink size={11}/>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={onAdopt}
                    className="inline-flex items-center gap-1 font-medium text-accent hover:underline"
                  >
                    <span>{L('去认领', 'Adopt')}</span>
                    <ArrowRight size={11}/>
                  </button>
                )}
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-500">{L('中断恢复', 'Auto-Recovery')}</span>
                <span className="font-medium text-zinc-800">{recoveryModeLabel}</span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-500">{L('定时任务', 'Schedules')}</span>
                <button
                  type="button"
                  onClick={() => onNavigateDeep({ category: 'schedules' })}
                  className="font-medium tabular-nums text-zinc-800 hover:text-accent"
                >
                  {L(`${schedulesEnabledCount} 个运行中`, `${schedulesEnabledCount} active`)}
                </button>
              </div>
            </div>
          </SettingsCard>

          {/* 4. 消息提醒与打扰 */}
          <SettingsCard padding="sm" className="flex flex-col justify-between gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <Bell size={14} className="shrink-0 text-zinc-400"/>
                <span className="truncate text-[13px] font-semibold text-zinc-900">
                  {L('消息提醒', 'Notifications')}
                </span>
              </div>
              <button
                type="button"
                aria-label={L('前往消息与打扰控制', 'Open Notifications')}
                onClick={() => onNavigateDeep({ category: 'notifications' })}
                className="ui-press grid min-h-[40px] min-w-[40px] shrink-0 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800 sm:h-7 sm:w-7 sm:min-h-0 sm:min-w-0"
              >
                <ChevronRight size={14}/>
              </button>
            </div>

            <div className="space-y-1.5 text-[12px]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-500">{L('提醒事件', 'Events')}</span>
                <span className="truncate font-medium text-zinc-800">
                  {notifEnabled
                    ? activeEventLabels.join(' / ') || L('已开启', 'On')
                    : L('已关闭', 'Muted')}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-500">{L('声音 / 弹窗', 'Sound / Popup')}</span>
                <span className="truncate font-medium text-zinc-800">
                  {localNotifPrefs.soundEnabled ? L('声音开', 'Sound on') : L('静音', 'Muted')}
                  {' · '}
                  {localNotifPrefs.popupWhen === 'background_only' ? L('仅后台', 'Background') : L('切走即弹', 'Inactive')}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-500">{L('防打扰', 'Anti-Spam')}</span>
                <span className="truncate font-medium tabular-nums text-zinc-800">
                  {notifCfg
                    ? `≥${notifCfg.antiSpam.minDurationSec}s · ${Math.round(notifCfg.antiSpam.coalesceWindowMs / 1000)}s`
                    : '≥10s · 3s'}
                </span>
              </div>
            </div>
          </SettingsCard>
        </div>
      </section>

      {/* ==================== 模块 C：一键场景预设（极简无胶囊堆砌） ==================== */}
      <section data-settings-field="overview-presets-section" className="scroll-mt-4 space-y-2.5">
        <div className="flex flex-wrap items-baseline justify-between gap-2 px-0.5">
          <span className="text-[12.5px] font-semibold text-zinc-700">
            {L('场景预设', 'Scenario Presets')}
          </span>
          <span className="text-[11.5px] text-zinc-400">
            {L('先预览变更再应用，随时一键撤销', 'Preview diff before applying · instant undo')}
          </span>
        </div>

        {/* 回滚横幅 */}
        {undoRecord && (
          <div
            data-testid="overview-preset-undo-banner"
            className="flex flex-col gap-2 rounded-xl border border-blue-200/80 bg-blue-50/50 px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="flex min-w-0 items-center gap-2 text-[12px] text-blue-800">
              <Sparkles size={13} className="shrink-0 text-blue-600"/>
              <span className="min-w-0 break-words font-medium">
                {L(
                  `已应用「${undoPresetName}」`,
                  `Applied "${undoPresetName}"`
                )}
              </span>
            </div>
            <button
              type="button"
              data-testid="overview-preset-undo-btn"
              disabled={undoing || applyingPresetId !== null || webDenied}
              onClick={() => void handleUndoPreset()}
              className="ui-press inline-flex min-h-[40px] shrink-0 items-center justify-center gap-1.5 rounded-lg border border-blue-200 bg-white px-2.5 text-[12px] font-medium text-blue-700 hover:bg-blue-50 disabled:opacity-50 sm:min-h-[28px]"
            >
              {undoing ? <Spinner size={12}/> : <RotateCcw size={12}/>}
              <span>{L('撤销还原', 'Undo')}</span>
            </button>
          </div>
        )}

        {/* 应用/撤销反馈 */}
        {presetFeedback && (
          <div>
            {presetFeedback.tone === 'error' ? (
              <SettingsEmptyOrErrorCard
                kind="error"
                compact
                title={L('操作未能完成', 'Action failed')}
                description={presetFeedback.message}
              />
            ) : (
              <div
                role="status"
                data-testid="overview-preset-feedback"
                className="ui-status-banner-in space-y-2 rounded-xl border border-emerald-200/80 bg-emerald-50/60 px-3.5 py-2.5 text-[12px] text-emerald-800"
              >
                <div className="flex items-center gap-2 font-medium">
                  <Check size={14} className="shrink-0 text-emerald-600"/>
                  <span>{presetFeedback.message}</span>
                </div>
                {presetFeedback.notices?.map((notice, idx) => (
                  <div key={idx} className="flex flex-wrap items-center justify-between gap-2 border-t border-emerald-200/60 pt-2 text-[11.5px] text-zinc-700">
                    <span>{notice.message}</span>
                    {notice.actionLabel && (
                      <button
                        type="button"
                        onClick={() => {
                          if (notice.actionKind === 'adopt-main') onAdopt();
                          else if (notice.target) onNavigateDeep(notice.target);
                        }}
                        className="font-semibold text-accent hover:underline"
                      >
                        {notice.actionLabel}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* 4 套预设精简网格 */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {presets.map(preset => {
            const preview = presetPreviews[preset.id];
            const isSelected = previewingPresetId === preset.id;
            const isApplied = undoRecord?.presetId === preset.id;
            return (
              <SettingsCard
                key={preset.id}
                fieldId={`preset-card-${preset.id}`}
                padding="sm"
                className={`flex flex-col justify-between gap-2.5 ${
                  isSelected ? 'border-accent ring-1 ring-accent/25' : ''
                }`}
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[13px] font-semibold text-zinc-900">{preset.name}</span>
                    {isApplied && (
                      <span className="text-[11px] font-medium text-blue-700">
                        {L('当前已应用', 'Applied')}
                      </span>
                    )}
                  </div>
                  <p className="mt-1 line-clamp-2 text-[12px] leading-[1.45] text-zinc-500">{preset.summary}</p>
                </div>

                <div className="flex items-center justify-between gap-2 pt-1">
                  {!preview.canApply && preview.blockedAction ? (
                    <button
                      type="button"
                      data-testid={`overview-preset-blocked-${preset.id}`}
                      onClick={() => {
                        if (preview.blockedAction?.kind === 'adopt-main') onAdopt();
                        else if (preview.blockedAction?.target) onNavigateDeep(preview.blockedAction.target);
                      }}
                      className="ui-press inline-flex min-h-[40px] w-full items-center justify-center gap-1 rounded-lg border border-amber-200 bg-amber-50/70 px-3 text-[12px] font-medium text-amber-800 hover:bg-amber-100/70 sm:min-h-[30px]"
                    >
                      <span>{preview.blockedAction.label}</span>
                      <ArrowRight size={12}/>
                    </button>
                  ) : (
                    <>
                      <span className="text-[11.5px] tabular-nums text-zinc-400">
                        {preview.changedCount > 0
                          ? L(`调整 ${preview.changedCount} 项`, `${preview.changedCount} change(s)`)
                          : L('已匹配', 'Matched')}
                      </span>
                      <button
                        type="button"
                        data-testid={`overview-preset-preview-${preset.id}`}
                        onClick={() => setPreviewingPresetId(curr => (curr === preset.id ? null : preset.id))}
                        className={`ui-press inline-flex min-h-[40px] shrink-0 items-center gap-1 rounded-lg px-2.5 text-[12px] font-medium sm:min-h-[28px] ${
                          isSelected
                            ? 'bg-accent text-accent-fg'
                            : 'border border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50 hover:text-zinc-900'
                        }`}
                      >
                        <span>{isSelected ? L('收起', 'Close') : L('预览并应用', 'Preview')}</span>
                      </button>
                    </>
                  )}
                </div>
              </SettingsCard>
            );
          })}
        </div>

        {/* 展开的字段级 Diff 预览抽屉 */}
        <Disclosure open={Boolean(activePreview)}>
          {activePreview && (
            <SettingsCard
              padding="md"
              data-testid="overview-preset-diff-tray"
              className="mt-3 border-accent/35 bg-zinc-50/50"
            >
              <div className="flex flex-wrap items-start justify-between gap-2 pb-3">
                <div className="min-w-0">
                  <div className="text-[13.5px] font-semibold text-zinc-900">
                    {L(`变更预览：${activePreview.preset.name}`, `Change Preview: ${activePreview.preset.name}`)}
                  </div>
                  <p className="mt-0.5 text-[12px] text-zinc-500">
                    {L(
                      '以下字段将在点击「确认应用」后写入，原有配置会自动存入本地快照以便随时一键还原。',
                      'These fields will be updated upon confirmation. Your previous values are saved locally for instant undo.'
                    )}
                  </p>
                </div>
                <SettingsStatusPill tone={activePreview.changedCount > 0 ? 'accent' : 'ok'} size="xs">
                  {L(`变更 ${activePreview.changedCount} / ${activePreview.diffs.length} 项`, `${activePreview.changedCount} / ${activePreview.diffs.length} changed`)}
                </SettingsStatusPill>
              </div>

              {activePreview.notices.length > 0 && (
                <div className="mb-3 space-y-2">
                  {activePreview.notices.map((notice, idx) => (
                    <div
                      key={idx}
                      className={`flex flex-col gap-2 rounded-xl border px-3 py-2 text-[12px] sm:flex-row sm:items-center sm:justify-between ${
                        notice.tone === 'warn'
                          ? 'border-amber-200 bg-amber-50/75 text-amber-800'
                          : 'border-zinc-200 bg-white text-zinc-600'
                      }`}
                    >
                      <span className="min-w-0 break-words">{notice.message}</span>
                      {notice.actionLabel && (
                        <button
                          type="button"
                          onClick={() => {
                            if (notice.actionKind === 'adopt-main') onAdopt();
                            else if (notice.target) onNavigateDeep(notice.target);
                          }}
                          className="ui-press inline-flex min-h-[34px] shrink-0 items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 text-[11.5px] font-medium text-zinc-800 hover:bg-zinc-50 sm:min-h-[26px]"
                        >
                          <span>{notice.actionLabel}</span>
                          <ChevronRight size={12}/>
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}

              <div className="overflow-hidden rounded-xl border border-zinc-200/85 bg-white divide-y divide-zinc-100">
                {activePreview.diffs.map((diff, idx) => (
                  <div
                    key={`${diff.scope}-${diff.fieldLabel}-${idx}`}
                    className="flex flex-col gap-1 px-3 py-2 text-[12px] sm:flex-row sm:items-center sm:justify-between sm:gap-3"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="rounded bg-zinc-100 px-1.5 py-px text-[10.5px] font-medium text-zinc-500">
                        {diff.scope}
                      </span>
                      <span className="font-medium text-zinc-800">{diff.fieldLabel}</span>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5 text-[11.5px]">
                      <span className={diff.changed ? 'text-zinc-400 line-through' : 'text-zinc-500'}>
                        {diff.fromValue}
                      </span>
                      <ArrowRight size={11} className="shrink-0 text-zinc-400"/>
                      <span className={diff.changed ? 'font-semibold text-accent' : 'text-zinc-500'}>
                        {diff.toValue}
                      </span>
                    </div>
                  </div>
                ))}
              </div>

              <div className="mt-3 flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-end">
                <button
                  type="button"
                  onClick={() => setPreviewingPresetId(null)}
                  className="ui-press inline-flex min-h-[44px] items-center justify-center rounded-xl border border-zinc-200 bg-white px-3.5 text-[12.5px] font-medium text-zinc-700 hover:bg-zinc-50 sm:min-h-[34px] sm:rounded-lg"
                >
                  {L('取消', 'Cancel')}
                </button>
                <button
                  type="button"
                  data-testid="overview-preset-confirm-apply"
                  disabled={applyingPresetId !== null || webDenied}
                  onClick={() => void handleApplyPreset(activePreview.preset.id)}
                  className="ui-press inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl bg-accent px-4 text-[12.5px] font-medium text-accent-fg hover:opacity-90 disabled:opacity-50 sm:min-h-[34px] sm:rounded-lg"
                >
                  {applyingPresetId === activePreview.preset.id ? <Spinner size={13}/> : <Check size={13}/>}
                  <span>
                    {L(
                      `确认应用（${activePreview.changedCount} 项变更）`,
                      `Apply Preset (${activePreview.changedCount} change${activePreview.changedCount === 1 ? '' : 's'})`
                    )}
                  </span>
                </button>
              </div>
            </SettingsCard>
          )}
        </Disclosure>
      </section>
    </div>
  );
}
