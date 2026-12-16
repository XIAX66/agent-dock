import { useMemo, useState } from 'react';
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  Bell,
  Bot,
  Check,
  CheckCircle2,
  ChevronRight,
  Cpu,
  ExternalLink,
  PawPrint,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Wand2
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
  SettingsSectionHeader,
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
  const avatarConnected = Boolean(larkAvatarStatus?.connected);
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
    <div data-testid="settings-overview-panel" className="mx-auto max-w-4xl space-y-6">
      {/* ==================== 模块 A：前置依赖实时体检 ==================== */}
      <section data-settings-field="overview-health-card" className="scroll-mt-4">
        {healthReport.status === 'healthy' ? (
          <SettingsCard padding="sm" className="border-emerald-200/85 bg-emerald-50/45">
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl border border-emerald-200 bg-white text-emerald-600">
                  <ShieldCheck size={16}/>
                </span>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[13.5px] font-semibold text-zinc-900">
                      {L('配置健康 · 全部前置依赖就绪', 'All Set · All prerequisite checks passed')}
                    </span>
                    <SettingsStatusPill tone="ok" size="xs" dot>
                      {`${healthReport.passedCount}/${healthReport.totalCount}`}
                    </SettingsStatusPill>
                  </div>
                  <p className="mt-0.5 text-[12px] text-zinc-600">
                    {L(
                      'AI 助手、执行引擎、LLM 接口、飞书通道与通知路由均未发现冲突或缺失。',
                      'Agents, runtime engine, LLM endpoint, Lark channels, and notifications have no missing prerequisites.'
                    )}
                  </p>
                </div>
              </div>
              <button
                type="button"
                aria-expanded={showAllChecks}
                data-testid="overview-health-toggle-details"
                onClick={() => setShowAllChecks(prev => !prev)}
                className="ui-press inline-flex min-h-[40px] shrink-0 items-center gap-1 rounded-lg border border-emerald-200/90 bg-white px-2.5 text-[12px] font-medium text-emerald-700 hover:bg-emerald-50 sm:min-h-[30px]"
              >
                <span>{showAllChecks ? L('收起明细', 'Hide checks') : L('查看 8 项体检明细', 'View 8 checks')}</span>
                <ChevronRight
                  size={13}
                  className={`transition-transform duration-150 ${showAllChecks ? 'rotate-90' : ''}`}
                />
              </button>
            </div>

            <Disclosure open={showAllChecks}>
              <div className="mt-3 grid grid-cols-1 gap-1.5 border-t border-emerald-200/60 pt-3 sm:grid-cols-2">
                {healthReport.checks.map(check => (
                  <div
                    key={check.id}
                    className="flex items-center justify-between gap-2 rounded-lg border border-emerald-200/60 bg-white/85 px-2.5 py-1.5 text-[11.5px]"
                  >
                    <span className="inline-flex min-w-0 items-center gap-1.5 text-zinc-800">
                      <CheckCircle2 size={13} className="shrink-0 text-emerald-600"/>
                      <span className="truncate font-medium">{check.label}</span>
                    </span>
                    <span className="shrink-0 truncate text-[11px] text-zinc-500">{check.summary}</span>
                  </div>
                ))}
              </div>
            </Disclosure>
          </SettingsCard>
        ) : (
          <SettingsCard
            variant={healthReport.status === 'blocker' ? 'danger' : 'warning'}
            padding="md"
          >
            <SettingsSectionHeader
              icon={healthReport.status === 'blocker' ? AlertCircle : AlertTriangle}
              title={L('前置依赖体检', 'Prerequisite Health Checks')}
              description={L(
                '实时检测会导致功能静默失效或体验受限的依赖断点，点击右侧按钮一键定位修复。',
                'Live checks for missing dependencies that can cause silent failures — click an action to jump directly to the fix.'
              )}
              badge={
                <div className="flex flex-wrap items-center gap-1.5">
                  {healthReport.blockers.length > 0 && (
                    <SettingsStatusPill tone="error" dot size="xs">
                      {L(`${healthReport.blockers.length} 项阻塞`, `${healthReport.blockers.length} blocker(s)`)}
                    </SettingsStatusPill>
                  )}
                  {healthReport.warnings.length > 0 && (
                    <SettingsStatusPill tone="warn" dot size="xs">
                      {L(`${healthReport.warnings.length} 项提醒`, `${healthReport.warnings.length} warning(s)`)}
                    </SettingsStatusPill>
                  )}
                </div>
              }
              actions={
                <button
                  type="button"
                  aria-expanded={showAllChecks}
                  data-testid="overview-health-toggle-details"
                  onClick={() => setShowAllChecks(prev => !prev)}
                  className="ui-press inline-flex min-h-[40px] items-center gap-1 rounded-lg border border-zinc-200/90 bg-white px-2.5 text-[11.5px] font-medium text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900 sm:min-h-0 sm:h-7"
                >
                  <span>{L(`全部 ${healthReport.totalCount} 项`, `All ${healthReport.totalCount}`)}</span>
                  <ChevronRight
                    size={12}
                    className={`transition-transform duration-150 ${showAllChecks ? 'rotate-90' : ''}`}
                  />
                </button>
              }
            />

            <div className="space-y-2">
              {healthReport.issues.map(issue => {
                const isBlocker = issue.severity === 'blocker';
                return (
                  <div
                    key={issue.id}
                    data-testid={`overview-health-issue-${issue.id}`}
                    className={`flex flex-col gap-2.5 rounded-xl border bg-white px-3.5 py-3 sm:flex-row sm:items-center sm:justify-between ${
                      isBlocker ? 'border-red-200/90' : 'border-amber-200/90'
                    }`}
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-2.5">
                      <span
                        className={`mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-lg ${
                          isBlocker ? 'bg-red-50 text-red-600' : 'bg-amber-50 text-amber-700'
                        }`}
                      >
                        {isBlocker ? <AlertCircle size={14}/> : <AlertTriangle size={14}/>}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[13px] font-semibold text-zinc-900">{issue.title}</span>
                          <span className="rounded border border-zinc-200/80 bg-zinc-50 px-1.5 py-px font-mono text-[10px] text-zinc-500">
                            {issue.id}
                          </span>
                        </div>
                        <p className="mt-0.5 text-[12px] leading-[1.5] text-zinc-600">{issue.description}</p>
                      </div>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-1.5 sm:pl-2">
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
                            : 'border border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100'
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
              <div className="mt-3 grid grid-cols-1 gap-1.5 border-t border-zinc-200/70 pt-3 sm:grid-cols-2">
                {healthReport.checks.map(check => (
                  <div
                    key={check.id}
                    className="flex items-center justify-between gap-2 rounded-lg border border-zinc-200/80 bg-white/90 px-2.5 py-1.5 text-[11.5px]"
                  >
                    <span className="inline-flex min-w-0 items-center gap-1.5 text-zinc-800">
                      {check.status === 'ok' ? (
                        <CheckCircle2 size={13} className="shrink-0 text-emerald-600"/>
                      ) : check.status === 'blocker' ? (
                        <AlertCircle size={13} className="shrink-0 text-red-600"/>
                      ) : (
                        <AlertTriangle size={13} className="shrink-0 text-amber-600"/>
                      )}
                      <span className="truncate font-medium">{check.label}</span>
                    </span>
                    <span className="shrink-0 truncate text-[11px] text-zinc-500">{check.summary}</span>
                  </div>
                ))}
              </div>
            </Disclosure>
          </SettingsCard>
        )}
      </section>

      {/* ==================== 模块 B：当前生效总览（2×2 卡片网格） ==================== */}
      <section data-settings-field="overview-effective-cards" className="scroll-mt-4">
        <SettingsSectionHeader
          icon={Activity}
          title={L('当前生效总览', 'Active Configuration Snapshot')}
          description={L(
            '一眼确认当前运行的 AI 大脑、飞书通道、主会话自动化与消息提醒状态，点击卡片直达微调。',
            'At-a-glance status of your active AI runtime, Lark channels, Main Session policies, and alerts.'
          )}
        />

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {/* 1. AI 大脑与引擎 */}
          <SettingsCard padding="sm" className="flex flex-col justify-between gap-3">
            <div className="flex items-start justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl border border-zinc-200/80 bg-zinc-50 text-accent">
                  <Cpu size={15}/>
                </span>
                <div className="min-w-0">
                  <div className="truncate text-[13px] font-semibold text-zinc-900">
                    {L('AI 大脑与引擎', 'Brain & Runtime')}
                  </div>
                  <div className="truncate text-[11.5px] text-zinc-500">
                    {L('CLI 助手 · 执行引擎 · LLM 接口', 'Agents · Engine · LLM endpoint')}
                  </div>
                </div>
              </div>
              <button
                type="button"
                aria-label={L('前往模型与运行引擎', 'Open Models & Engines')}
                onClick={() => onNavigateDeep({ category: 'models-engines' })}
                className="ui-press grid min-h-[40px] min-w-[40px] shrink-0 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800 sm:h-8 sm:w-8 sm:min-h-0 sm:min-w-0"
              >
                <ChevronRight size={15}/>
              </button>
            </div>

            <div className="space-y-1.5 text-[12px]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-500">{L('可用助手', 'Active Agents')}</span>
                <button
                  type="button"
                  onClick={() => onNavigateDeep({ category: 'agents' })}
                  className="inline-flex min-w-0 items-center gap-1 font-medium text-zinc-800 hover:text-accent"
                >
                  <Bot size={12} className="shrink-0 text-zinc-400"/>
                  <span className="truncate">
                    {activeAgents.length > 0
                      ? L(`${activeAgents.length} 个（${activeAgents[0]!.name} 等）`, `${activeAgents.length} (${activeAgents[0]!.name})`)
                      : L('0 个可用', '0 available')}
                  </span>
                </button>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-500">{L('全局执行引擎', 'Default Engine')}</span>
                <span className="truncate font-medium text-zinc-800">
                  {defaultEngineLabel}
                  {overrideEngineCount > 0
                    ? L(` · ${overrideEngineCount} 个覆写`, ` · ${overrideEngineCount} overridden`)
                    : ''}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-500">{L('AI 辅助 LLM', 'AI Assist LLM')}</span>
                <SettingsStatusPill tone={llm?.configured ? 'ok' : 'warn'} size="xs">
                  {llm?.configured ? llm.model || L('已配置', 'Configured') : L('未配置', 'Not set')}
                </SettingsStatusPill>
              </div>
            </div>
          </SettingsCard>

          {/* 2. 飞书与外部通道 */}
          <SettingsCard padding="sm" className="flex flex-col justify-between gap-3">
            <div className="flex items-start justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl border border-zinc-200/80 bg-zinc-50 text-accent">
                  <LarkIcon size={15}/>
                </span>
                <div className="min-w-0">
                  <div className="truncate text-[13px] font-semibold text-zinc-900">
                    {L('飞书与外部通道', 'Lark & Channels')}
                  </div>
                  <div className="truncate text-[11.5px] text-zinc-500">
                    {L('机器人长连接 · 个人分身 · 群正则', 'Lark Bots · Avatar · Regex rules')}
                  </div>
                </div>
              </div>
              <button
                type="button"
                aria-label={L('前往飞书机器人', 'Open Lark Bots')}
                onClick={() => onNavigateDeep({ category: 'lark' })}
                className="ui-press grid min-h-[40px] min-w-[40px] shrink-0 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800 sm:h-8 sm:w-8 sm:min-h-0 sm:min-w-0"
              >
                <ChevronRight size={15}/>
              </button>
            </div>

            <div className="space-y-1.5 text-[12px]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-500">{L('飞书机器人', 'Lark Bots')}</span>
                <SettingsStatusPill
                  tone={enabledBots.length > 0 ? 'ok' : totalBots > 0 ? 'warn' : 'neutral'}
                  dot={enabledBots.length > 0}
                  size="xs"
                >
                  {enabledBots.length > 0
                    ? L(`${enabledBots.length} 在线`, `${enabledBots.length} online`)
                    : totalBots > 0
                      ? L(`${totalBots} 已配 · 未监听`, `${totalBots} idle`)
                      : L('未配置', 'None')}
                </SettingsStatusPill>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-500">{L('AI 飞书分身', 'Lark Avatar')}</span>
                <button
                  type="button"
                  onClick={() => onNavigateDeep({ category: 'lark-avatar', subTab: 'settings' })}
                  className="truncate font-medium text-zinc-800 hover:text-accent"
                >
                  {avatarConnected
                    ? `${avatarRouteText} → ${avatarForwardText}`
                    : L('未连接', 'Disconnected')}
                </button>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-500">{L('群自动触发规则', 'Regex Rules')}</span>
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
          <SettingsCard padding="sm" className="flex flex-col justify-between gap-3">
            <div className="flex items-start justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl border border-zinc-200/80 bg-zinc-50 text-accent">
                  <PawPrint size={15}/>
                </span>
                <div className="min-w-0">
                  <div className="truncate text-[13px] font-semibold text-zinc-900">
                    {L('主会话与自动化', 'Main Session & Automation')}
                  </div>
                  <div className="truncate text-[11.5px] text-zinc-500">
                    {L('主会话督办 · 崩溃恢复 · 定时任务', 'Companion · Recovery · Schedules')}
                  </div>
                </div>
              </div>
              <button
                type="button"
                aria-label={L('前往主会话与托管策略', 'Open Main Session & Policies')}
                onClick={() => onNavigateDeep({ category: 'automation' })}
                className="ui-press grid min-h-[40px] min-w-[40px] shrink-0 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800 sm:h-8 sm:w-8 sm:min-h-0 sm:min-w-0"
              >
                <ChevronRight size={15}/>
              </button>
            </div>

            <div className="space-y-1.5 text-[12px]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-500">{L('主会话状态', 'Main Session')}</span>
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
                    <span>{L('未认领 · 去认领', 'Not adopted · Adopt')}</span>
                    <ArrowRight size={11}/>
                  </button>
                )}
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-500">{L('崩溃自动恢复', 'Auto-Recovery')}</span>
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
          <SettingsCard padding="sm" className="flex flex-col justify-between gap-3">
            <div className="flex items-start justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl border border-zinc-200/80 bg-zinc-50 text-accent">
                  <Bell size={15}/>
                </span>
                <div className="min-w-0">
                  <div className="truncate text-[13px] font-semibold text-zinc-900">
                    {L('消息提醒与打扰', 'Notifications & Noise')}
                  </div>
                  <div className="truncate text-[11.5px] text-zinc-500">
                    {L('触发事件 · 提示音 · 飞书推 · 节流', 'Events · Sound · Lark push · Throttle')}
                  </div>
                </div>
              </div>
              <button
                type="button"
                aria-label={L('前往消息与打扰控制', 'Open Notifications')}
                onClick={() => onNavigateDeep({ category: 'notifications' })}
                className="ui-press grid min-h-[40px] min-w-[40px] shrink-0 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800 sm:h-8 sm:w-8 sm:min-h-0 sm:min-w-0"
              >
                <ChevronRight size={15}/>
              </button>
            </div>

            <div className="space-y-1.5 text-[12px]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-500">{L('通知与事件', 'Alerts & Events')}</span>
                <span className="truncate font-medium text-zinc-800">
                  {notifEnabled
                    ? activeEventLabels.join(' / ') || L('已开启', 'On')
                    : L('已总关闭', 'Muted')}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-500">{L('本机声音 / 弹窗', 'Sound / Popup')}</span>
                <span className="truncate font-medium text-zinc-800">
                  {localNotifPrefs.soundEnabled ? L('声音开', 'Sound on') : L('静音', 'Muted')}
                  {' · '}
                  {localNotifPrefs.popupWhen === 'background_only' ? L('仅后台', 'Background') : L('切走即弹', 'Inactive')}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-500">{L('防打扰节流', 'Anti-Spam')}</span>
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

      {/* ==================== 模块 C：4 套安全可逆场景预设 ==================== */}
      <section data-settings-field="overview-presets-section" className="scroll-mt-4">
        <SettingsSectionHeader
          icon={Wand2}
          title={L('一键场景预设（可预览 · 随时撤销）', 'One-Click Scenario Presets (Preview & Undo)')}
          description={L(
            '不想逐项翻配置？挑选贴近你的工作流，先预览字段变更再应用；应用前自动备份快照，随时一键无损还原。',
            'Pick a workflow preset, inspect the exact field diff before applying, and roll back cleanly in one click anytime.'
          )}
        />

        {/* 回滚横幅 */}
        {undoRecord && (
          <div
            data-testid="overview-preset-undo-banner"
            className="mb-3 flex flex-col gap-2.5 rounded-xl border border-blue-200/85 bg-blue-50/60 px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="flex min-w-0 items-center gap-2 text-[12.5px] text-blue-800">
              <Sparkles size={14} className="shrink-0 text-blue-600"/>
              <span className="min-w-0 break-words font-medium">
                {L(
                  `最近已应用预设「${undoPresetName}」· 保留完整还原快照`,
                  `Active preset "${undoPresetName}" · Full rollback snapshot ready`
                )}
              </span>
            </div>
            <button
              type="button"
              data-testid="overview-preset-undo-btn"
              disabled={undoing || applyingPresetId !== null || webDenied}
              onClick={() => void handleUndoPreset()}
              className="ui-press inline-flex min-h-[40px] shrink-0 items-center justify-center gap-1.5 rounded-lg border border-blue-200 bg-white px-3 text-[12px] font-medium text-blue-700 hover:bg-blue-50 disabled:opacity-50 sm:min-h-[30px]"
            >
              {undoing ? <Spinner size={12}/> : <RotateCcw size={12}/>}
              <span>{L('撤销并还原到应用前', 'Undo & restore previous')}</span>
            </button>
          </div>
        )}

        {/* 应用/撤销反馈 */}
        {presetFeedback && (
          <div className="mb-3">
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
                className="ui-status-banner-in space-y-2 rounded-xl border border-emerald-200 bg-emerald-50/75 px-3.5 py-2.5 text-[12px] text-emerald-800"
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

        {/* 4 套预设卡片网格 */}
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
                className={`flex flex-col justify-between gap-3 ${
                  isSelected ? 'border-accent ring-1 ring-accent/25' : ''
                }`}
              >
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <span className="text-[13.5px] font-semibold text-zinc-900">{preset.name}</span>
                    {isApplied ? (
                      <SettingsStatusPill tone="info" size="xs">
                        {L('当前已应用', 'Applied')}
                      </SettingsStatusPill>
                    ) : preset.zeroPrerequisites ? (
                      <SettingsStatusPill tone="ok" size="xs">
                        {L('开箱即用', 'Ready now')}
                      </SettingsStatusPill>
                    ) : (
                      <SettingsStatusPill tone="neutral" size="xs">
                        {preset.audience}
                      </SettingsStatusPill>
                    )}
                  </div>
                  <p className="mt-1.5 text-[12px] leading-[1.5] text-zinc-600">{preset.summary}</p>
                  <div className="mt-2.5 flex flex-wrap gap-1.5">
                    {preset.highlights.map(hl => (
                      <span
                        key={hl}
                        className="rounded-md border border-zinc-200/80 bg-zinc-50 px-1.5 py-0.5 text-[10.5px] font-medium text-zinc-600"
                      >
                        {hl}
                      </span>
                    ))}
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 border-t border-zinc-100 pt-2.5">
                  {!preview.canApply && preview.blockedAction ? (
                    <button
                      type="button"
                      data-testid={`overview-preset-blocked-${preset.id}`}
                      onClick={() => {
                        if (preview.blockedAction?.kind === 'adopt-main') onAdopt();
                        else if (preview.blockedAction?.target) onNavigateDeep(preview.blockedAction.target);
                      }}
                      className="ui-press inline-flex min-h-[40px] w-full items-center justify-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-3 text-[12px] font-medium text-amber-800 hover:bg-amber-100 sm:min-h-[32px]"
                    >
                      <span>{preview.blockedAction.label}</span>
                      <ArrowRight size={12}/>
                    </button>
                  ) : (
                    <>
                      <span className="text-[11.5px] tabular-nums text-zinc-500">
                        {preview.changedCount > 0
                          ? L(`将调整 ${preview.changedCount} 项配置`, `${preview.changedCount} change(s)`)
                          : L('当前配置已与该预设一致', 'Already matches preset')}
                      </span>
                      <button
                        type="button"
                        data-testid={`overview-preset-preview-${preset.id}`}
                        onClick={() => setPreviewingPresetId(curr => (curr === preset.id ? null : preset.id))}
                        className={`ui-press inline-flex min-h-[40px] shrink-0 items-center gap-1 rounded-lg px-3 text-[12px] font-medium sm:min-h-[30px] ${
                          isSelected
                            ? 'bg-accent text-accent-fg'
                            : 'border border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50 hover:text-zinc-900'
                        }`}
                      >
                        <span>{isSelected ? L('收起预览', 'Close preview') : L('预览并应用', 'Preview & apply')}</span>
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
