import {
  resolveLarkReactionTriggerEmojis,
  type Locale,
  type TaskRecoveryConfig,
  type TaskRecoveryConfigInput
} from '@agent-dock/agent-dock-shared';
import {
  api,
  type LarkAvatarConfigRecord,
  type LarkAvatarStatus,
  type LarkBotConfig,
  type LarkConfig,
  type NotificationConfigState,
  type NotificationServerConfig,
  type SideChatConfig,
  type SideChatConfigState
} from '../api';
import { bi, getCurrentLocale } from '../i18n';
import {
  DEFAULT_SERVER_NOTIFICATION_CONFIG,
  MASKED_SECRET_SENTINEL,
  defaultLocalNotificationPrefs,
  updateLocalNotificationPrefs,
  type NotificationLocalPrefs
} from '../notifications-local';
import type { SettingsDeepLinkTarget } from './settings-context';
import { getEnabledLarkBots } from './settings-health';

export const SETTINGS_PRESET_UNDO_STORAGE_KEY = 'agentdock:settings-preset-undo:v1';

export type SettingsPresetId =
  | 'unified-main'
  | 'quiet-group'
  | 'personal-avatar'
  | 'focus-zero';

export interface SettingsPresetDefinition {
  id: SettingsPresetId;
  name: string;
  nameBi: readonly [string, string];
  audience: string;
  summary: string;
  highlights: readonly string[];
  zeroPrerequisites?: boolean;
}

export interface SettingsPresetDiffItem {
  scope: string;
  fieldLabel: string;
  fromValue: string;
  toValue: string;
  changed: boolean;
}

export interface SettingsPresetNotice {
  tone: 'info' | 'warn';
  message: string;
  actionLabel?: string;
  actionKind?: 'adopt-main' | 'navigate';
  target?: SettingsDeepLinkTarget;
}

export interface SettingsPresetPreview {
  preset: SettingsPresetDefinition;
  diffs: SettingsPresetDiffItem[];
  changedCount: number;
  canApply: boolean;
  blockedReason?: string;
  blockedAction?: {
    label: string;
    kind: 'adopt-main' | 'navigate';
    target?: SettingsDeepLinkTarget;
  };
  notices: SettingsPresetNotice[];
}

export interface SettingsPresetContext {
  mainSessionId?: string | null;
  larkConfig?: Pick<LarkConfig, 'bots' | 'listeningDisabled'> | null;
  larkAvatarConfig?: LarkAvatarConfigRecord | null;
  larkAvatarStatus?: Pick<LarkAvatarStatus, 'configured' | 'connected'> | null;
  notifications?: Pick<NotificationConfigState, 'config'> | null;
  localNotifications?: NotificationLocalPrefs | null;
  taskRecovery?: TaskRecoveryConfig | null;
  sideChat?: Pick<SideChatConfigState, 'config'> | null;
}

export interface LarkBotRollbackEntry {
  appId: string;
  defaultAgentId?: string;
  quietReply: boolean;
  showQueuedCard: boolean;
  mentionOnProgressCard: boolean;
  groupSessionScope: 'user' | 'chat' | 'per_turn';
}

export interface SettingsPresetUndoRecord {
  version: 1;
  presetId: SettingsPresetId;
  presetNameBi: readonly [string, string];
  appliedAt: string;
  previous: {
    larkAvatar?: Partial<LarkAvatarConfigRecord['config']>;
    larkBots?: LarkBotRollbackEntry[];
    notifications?: NotificationServerConfig;
    localNotifications?: NotificationLocalPrefs;
    taskRecovery?: TaskRecoveryConfig;
    sideChat?: SideChatConfig;
  };
}

export interface SettingsPresetApiDeps {
  saveLarkAvatarConfig: typeof api.saveLarkAvatarConfig;
  saveLarkConfig: typeof api.saveLarkConfig;
  saveNotificationsConfig: typeof api.saveNotificationsConfig;
  saveTaskRecoveryConfig: (patch: TaskRecoveryConfigInput) => Promise<unknown>;
  saveSideChatConfig: typeof api.saveSideChatConfig;
  updateLocalNotifications: (patch: Partial<NotificationLocalPrefs>, storage?: Storage | null) => NotificationLocalPrefs;
}

const DEFAULT_API_DEPS: SettingsPresetApiDeps = {
  saveLarkAvatarConfig: api.saveLarkAvatarConfig,
  saveLarkConfig: api.saveLarkConfig,
  saveNotificationsConfig: api.saveNotificationsConfig,
  saveTaskRecoveryConfig: api.saveTaskRecoveryConfig,
  saveSideChatConfig: api.saveSideChatConfig,
  updateLocalNotifications: updateLocalNotificationPrefs
};

const DEFAULT_TASK_RECOVERY: TaskRecoveryConfig = {
  mode: 'auto',
  windowMinutes: 15,
  maxAutoAttempts: 1,
  staggerSeconds: 3
};

const DEFAULT_SIDE_CHAT: SideChatConfig = {
  targetMode: 'follow_current',
  openMode: 'side_pane',
  btwEnabled: true,
  triggerPrefix: '/btw',
  btwSessionReuse: 'new_session'
};

/**
 * 保留已存 Webhook 密文哨兵，防止通过预设写入或撤销通知配置时意外清空用户密钥。
 */
export function sanitizeNotificationConfigForSave(config: NotificationServerConfig): NotificationServerConfig {
  return {
    ...config,
    events: { ...config.events },
    antiSpam: { ...config.antiSpam },
    scopes: { ...config.scopes },
    lark: { ...config.lark },
    commandHook: { ...config.commandHook },
    webhooks: config.webhooks.map(hook => ({
      ...hook,
      headers: hook.headers.map(h => ({ ...h })),
      secret: hook.secret === undefined && hook.hasSecret ? MASKED_SECRET_SENTINEL : hook.secret
    }))
  };
}

export function getSettingsPresets(locale: Locale = getCurrentLocale()): readonly SettingsPresetDefinition[] {
  const L = (zh: string, en: string) => bi(zh, en, locale);
  return [
    {
      id: 'unified-main',
      nameBi: ['主会话统一收口', 'Unified Main Session'],
      name: L('主会话统一收口', 'Unified Main Session'),
      audience: L('单人主力 · 全局掌控', 'Solo power user'),
      summary: L(
        '飞书分身与表情触发全部汇入主会话并仅发终稿，搭配自动崩溃恢复与精简异常提醒。',
        'Route Lark Avatar & emoji triggers into your Main Session with final-only replies, auto-recovery, and clean alerts.'
      ),
      highlights: [
        L('分身/表情 → 主会话', 'Avatar/Emoji → Main'),
        L('自动崩溃恢复', 'Auto recovery'),
        L('子任务静音 / 定时仅失败提醒', 'Subtasks muted / failed schedules')
      ]
    },
    {
      id: 'quiet-group',
      nameBi: ['群聊静默助手', 'Quiet Group Assistant'],
      name: L('群聊静默助手', 'Quiet Group Assistant'),
      audience: L('团队工作群 · 拒绝刷屏', 'Team group chats'),
      summary: L(
        '关闭机器人排队卡与进度 @ 刷屏、只发安静终稿并按群共享上下文，同时开启离开推送与跳过原群防重复。',
        'Silence queued/progress cards on Lark bots, share group context, and enable away-only anti-spam alerts.'
      ),
      highlights: [
        L('安静终稿 · 无排队卡', 'Quiet final reply'),
        L('同群共享上下文', 'Shared group context'),
        L('跳过原群防重复推', 'Skip original Lark chat')
      ]
    },
    {
      id: 'personal-avatar',
      nameBi: ['个人飞书分身（仅发终稿）', 'Personal Lark Avatar (Final Only)'],
      name: L('个人飞书分身（仅发终稿）', 'Personal Lark Avatar (Final Only)'),
      audience: L('个人私聊 / 贴表情派活', 'Personal DM & emoji'),
      summary: L(
        '独立分身会话 + 锚点记忆 + OK 表情触发自动回发终稿，关闭易混淆的已读确认贴表情回执。',
        'Isolated avatar sessions with anchor memory, OK emoji triggers replying back, and duplicate read-receipt emojis off.'
      ),
      highlights: [
        L('OK 表情触发 + 发回飞书', 'OK emoji trigger + reply back'),
        L('关闭冗余确认表情回执', 'No duplicate emoji receipt'),
        L('独立会话 · 仅发终稿', 'Isolated · Final reply only')
      ]
    },
    {
      id: 'focus-zero',
      nameBi: ['专注零打扰模式', 'Deep Focus Zero-Distraction'],
      name: L('专注零打扰模式', 'Deep Focus Zero-Distraction'),
      audience: L('深度写代码 · 零前置依赖', 'Deep coding · Ready now'),
      summary: L(
        '关闭完成通知与提示音、仅保留失败与待审批告警、仅后台弹窗并提高防打扰阈值，旁聊默认复用副屏。',
        'Mute completion alerts & sounds, notify only on failures/approvals in background, and reuse side-pane chat.'
      ),
      highlights: [
        L('仅失败 / 待审批提醒', 'Failures & approvals only'),
        L('静音 · 仅后台弹窗', 'Muted · Background popup'),
        L('旁聊复用右侧副屏', 'Side-pane chat reuse')
      ],
      zeroPrerequisites: true
    }
  ];
}

function fmtBool(value: boolean, locale: Locale): string {
  return value ? bi('开启', 'On', locale) : bi('关闭', 'Off', locale);
}

function fmtRoute(route: string | undefined, locale: Locale): string {
  if (route === 'main') return bi('汇入主会话', 'Main session', locale);
  if (route === 'independent') return bi('独立轮次', 'Independent', locale);
  if (route === 'ask') return bi('先询问', 'Ask first', locale);
  return bi('独立分身会话', 'Avatar session', locale);
}

function fmtForward(mode: string | undefined, locale: Locale): string {
  if (mode === 'all') return bi('转发全部过程', 'All progress', locale);
  if (mode === 'none') return bi('仅本地留存', 'Local only', locale);
  return bi('仅发终稿', 'Final only', locale);
}

function fmtScheduledNotify(mode: string | undefined, locale: Locale): string {
  if (mode === 'all') return bi('全部提醒', 'All runs', locale);
  if (mode === 'off') return bi('关闭', 'Off', locale);
  return bi('仅失败提醒', 'Failed only', locale);
}

function fmtRecoveryMode(mode: string | undefined, locale: Locale): string {
  if (mode === 'confirm') return bi('交互确认卡', 'Confirm card', locale);
  if (mode === 'off') return bi('关闭', 'Off', locale);
  return bi('自动恢复', 'Auto', locale);
}

function pushDiff(
  diffs: SettingsPresetDiffItem[],
  scope: string,
  fieldLabel: string,
  fromValue: string,
  toValue: string
) {
  diffs.push({
    scope,
    fieldLabel,
    fromValue,
    toValue,
    changed: fromValue !== toValue
  });
}

function getCompleteLarkBots(larkConfig?: Pick<LarkConfig, 'bots' | 'listeningDisabled'> | null): LarkBotConfig[] {
  return (larkConfig?.bots ?? []).filter(bot => bot.configured && bot.setupComplete);
}

/**
 * 纯函数：计算指定场景预设的字段级变更预览（原值 → 新值）与前置依赖提醒。
 */
export function previewSettingsPreset(
  presetId: SettingsPresetId,
  ctx: SettingsPresetContext,
  locale: Locale = getCurrentLocale()
): SettingsPresetPreview {
  const L = (zh: string, en: string) => bi(zh, en, locale);
  const presets = getSettingsPresets(locale);
  const preset = presets.find(p => p.id === presetId) ?? presets[0]!;
  const diffs: SettingsPresetDiffItem[] = [];
  const notices: SettingsPresetNotice[] = [];

  const avatarCfg = ctx.larkAvatarConfig?.config;
  const avatarConfigured = ctx.larkAvatarStatus != null
    ? Boolean(ctx.larkAvatarStatus.configured)
    : Boolean(ctx.larkAvatarConfig);
  const avatarConnected = ctx.larkAvatarStatus != null
    ? Boolean(ctx.larkAvatarStatus.connected)
    : ctx.larkAvatarConfig?.state === 'connected';
  const notifCfg = ctx.notifications?.config ?? DEFAULT_SERVER_NOTIFICATION_CONFIG;
  const localPrefs = ctx.localNotifications ?? defaultLocalNotificationPrefs(false);
  const recoveryCfg = ctx.taskRecovery ?? DEFAULT_TASK_RECOVERY;
  const sideChatCfg = ctx.sideChat?.config ?? DEFAULT_SIDE_CHAT;
  const completeBots = getCompleteLarkBots(ctx.larkConfig);
  const enabledBots = getEnabledLarkBots(ctx.larkConfig);

  if (presetId === 'unified-main') {
    const canWriteAvatar = Boolean(avatarCfg && ctx.mainSessionId);
    if (!ctx.mainSessionId) {
      notices.push({
        tone: 'warn',
        message: L(
          '当前尚未认领主会话：为避免写出失效路由，本次将先应用通知与崩溃恢复部分；请先认领主会话以同步启用飞书汇入。',
          'No Main Session adopted yet: to avoid broken routes, only Notifications & Recovery will be applied until you adopt a Main Session.'
        ),
        actionLabel: L('先认领主会话', 'Adopt Main Session'),
        actionKind: 'adopt-main'
      });
    } else if (!avatarCfg) {
      notices.push({
        tone: 'info',
        message: L(
          '当前尚未配置 AI 飞书分身：将应用通知与崩溃恢复策略。',
          'Lark Avatar is not configured yet: Notifications & Recovery settings will be applied.'
        )
      });
    }

    if (canWriteAvatar && avatarCfg) {
      const avatarScope = L('AI 飞书分身', 'Lark Avatar');
      const reactionScope = L('飞书机器人 · 表情触发', 'Lark Bots · Emoji Trigger');
      pushDiff(diffs, avatarScope, L('消息路由', 'Message route'), fmtRoute(avatarCfg.messageRoute, locale), fmtRoute('main', locale));
      pushDiff(diffs, reactionScope, L('表情触发路由', 'Reaction trigger route'), fmtRoute(avatarCfg.reactionTriggerRoute, locale), fmtRoute('main', locale));
      pushDiff(diffs, reactionScope, L('表情回复发回飞书', 'Reaction reply back'), fmtBool(Boolean(avatarCfg.reactionReplyEnabled), locale), fmtBool(true, locale));
      pushDiff(diffs, avatarScope, L('回复转发模式', 'Reply forward mode'), fmtForward(avatarCfg.replyForwardMode, locale), fmtForward('final_only', locale));
    }

    const notifScope = L('消息与打扰控制', 'Notifications');
    pushDiff(diffs, notifScope, L('通知总开关', 'Notifications enabled'), fmtBool(notifCfg.enabled, locale), fmtBool(true, locale));
    pushDiff(diffs, notifScope, L('普通会话提醒', 'Normal sessions'), fmtBool(notifCfg.scopes.normalSessions, locale), fmtBool(true, locale));
    pushDiff(diffs, notifScope, L('子任务提醒', 'Assistant subtasks'), fmtBool(notifCfg.scopes.assistantSubtasks, locale), fmtBool(false, locale));
    pushDiff(diffs, notifScope, L('定时任务提醒', 'Scheduled runs'), fmtScheduledNotify(notifCfg.scopes.scheduledSessions, locale), fmtScheduledNotify('failed_only', locale));

    const recScope = L('崩溃自动恢复', 'Task Recovery');
    pushDiff(diffs, recScope, L('恢复模式', 'Recovery mode'), fmtRecoveryMode(recoveryCfg.mode, locale), fmtRecoveryMode('auto', locale));
    pushDiff(diffs, recScope, L('护栏参数', 'Guardrails'), `${recoveryCfg.windowMinutes}m / ${recoveryCfg.maxAutoAttempts}× / ${recoveryCfg.staggerSeconds}s`, '15m / 1× / 3s');

    return {
      preset,
      diffs,
      changedCount: diffs.filter(d => d.changed).length,
      canApply: true,
      notices
    };
  }

  if (presetId === 'quiet-group') {
    if (completeBots.length > 0) {
      for (const bot of completeBots) {
        const scope = L(`飞书机器人 · ${bot.name || bot.appId}`, `Lark Bot · ${bot.name || bot.appId}`);
        pushDiff(diffs, scope, L('安静终稿回复', 'Quiet final reply'), fmtBool(Boolean(bot.quietReply), locale), fmtBool(true, locale));
        pushDiff(diffs, scope, L('显示排队卡', 'Show queued card'), fmtBool(bot.showQueuedCard !== false, locale), fmtBool(false, locale));
        pushDiff(diffs, scope, L('进度卡 @ 提及', 'Mention on progress card'), fmtBool(bot.mentionOnProgressCard !== false, locale), fmtBool(false, locale));
        pushDiff(
          diffs,
          scope,
          L('群聊会话归属', 'Group session scope'),
          bot.groupSessionScope === 'chat' ? L('同群共享', 'Shared chat') : bot.groupSessionScope === 'per_turn' ? L('每次新开', 'New per turn') : L('按人隔离', 'Per user'),
          L('同群共享', 'Shared chat')
        );
      }
    } else {
      notices.push({
        tone: 'info',
        message: L(
          '当前尚无已完成两步配置的飞书机器人：将先应用通知防打扰与跳过原群规则。',
          'No fully configured Lark bots yet: anti-spam & skip-original-chat notification rules will be applied first.'
        ),
        actionLabel: L('去添加飞书机器人', 'Add Lark Bot'),
        actionKind: 'navigate',
        target: { category: 'lark', step: 1 }
      });
    }

    const notifScope = L('消息与打扰控制', 'Notifications');
    pushDiff(diffs, notifScope, L('最短提醒时长', 'Min duration'), `${notifCfg.antiSpam.minDurationSec}s`, '10s');
    pushDiff(diffs, notifScope, L('通知合并窗口', 'Coalesce window'), `${notifCfg.antiSpam.coalesceWindowMs}ms`, '8000ms');
    pushDiff(diffs, notifScope, L('仅离开时远程推', 'Remote only when away'), fmtBool(notifCfg.antiSpam.remoteOnlyWhenAway, locale), fmtBool(true, locale));
    pushDiff(diffs, notifScope, L('跳过原飞书群', 'Skip original Lark chat'), fmtBool(notifCfg.lark.skipOriginalLarkChat, locale), fmtBool(true, locale));

    return {
      preset,
      diffs,
      changedCount: diffs.filter(d => d.changed).length,
      canApply: true,
      notices
    };
  }

  if (presetId === 'personal-avatar') {
    const ready = avatarConfigured && (avatarConnected || Boolean(avatarCfg));
    if (!ready || !avatarCfg) {
      return {
        preset,
        diffs: [],
        changedCount: 0,
        canApply: false,
        blockedReason: L(
          '请先扫码登录个人 AI 飞书分身，再应用此预设。',
          'Sign in to your personal AI Lark Avatar via QR code before applying this preset.'
        ),
        blockedAction: {
          label: L('先登录飞书分身', 'Sign in to Lark Avatar'),
          kind: 'navigate',
          target: { category: 'lark-avatar', subTab: 'overview' }
        },
        notices
      };
    }

    if (enabledBots.length === 0) {
      notices.push({
        tone: 'warn',
        message: L(
          '当前没有已启用的飞书机器人长连接：应用预设后，别忘了开启 1 个机器人以承接 OK 表情触发事件（CHK-02）。',
          'No active Lark Bot listener yet: after applying, enable at least one Lark Bot so OK emoji triggers work (CHK-02).'
        ),
        actionLabel: L('去开启飞书机器人', 'Configure Lark Bot'),
        actionKind: 'navigate',
        target: { category: 'lark', step: 1 }
      });
    }

    const scope = L('AI 飞书分身', 'Lark Avatar');
    const reactionScope = L('飞书机器人 · 表情触发', 'Lark Bots · Emoji Trigger');
    pushDiff(diffs, scope, L('回复转发模式', 'Reply forward mode'), fmtForward(avatarCfg.replyForwardMode, locale), fmtForward('final_only', locale));
    pushDiff(diffs, scope, L('对话路由', 'Message route'), fmtRoute(avatarCfg.messageRoute, locale), fmtRoute('avatar', locale));
    pushDiff(
      diffs,
      scope,
      L('记忆作用域', 'Memory scope'),
      avatarCfg.contextScope === 'chat' ? L('整群共享', 'Whole chat') : L('锚点记忆', 'Anchor'),
      L('锚点记忆', 'Anchor')
    );
    pushDiff(diffs, scope, L('已读确认表情回执', 'Arrival ack emoji receipt'), fmtBool(Boolean(avatarCfg.emojiReactions), locale), fmtBool(false, locale));
    pushDiff(diffs, reactionScope, L('表情触发任务', 'Emoji trigger'), fmtBool(Boolean(avatarCfg.reactionTriggerEnabled), locale), fmtBool(true, locale));
    const currentTriggerEmojis = resolveLarkReactionTriggerEmojis(avatarCfg);
    pushDiff(diffs, reactionScope, L('触发目标表情', 'Trigger emoji'), currentTriggerEmojis.join(', ') || 'OK', 'OK');
    pushDiff(diffs, reactionScope, L('表情回复发回飞书', 'Reaction reply back'), fmtBool(Boolean(avatarCfg.reactionReplyEnabled), locale), fmtBool(true, locale));
    pushDiff(
      diffs,
      reactionScope,
      L('表情回复位置', 'Reaction reply mode'),
      avatarCfg.reactionReplyMode === 'thread' ? L('话题回复', 'Thread') : L('直接回复原消息', 'Reply directly'),
      L('直接回复原消息', 'Reply directly')
    );

    return {
      preset,
      diffs,
      changedCount: diffs.filter(d => d.changed).length,
      canApply: true,
      notices
    };
  }

  // focus-zero: 零前置依赖，任何用户随时可用
  const notifScope = L('消息与打扰控制', 'Notifications');
  pushDiff(diffs, notifScope, L('任务完成提醒', 'Completed event'), fmtBool(notifCfg.events.completed, locale), fmtBool(false, locale));
  pushDiff(diffs, notifScope, L('任务失败提醒', 'Failed event'), fmtBool(notifCfg.events.failed, locale), fmtBool(true, locale));
  pushDiff(diffs, notifScope, L('等待审批提醒', 'Approval event'), fmtBool(notifCfg.events.waitingApproval, locale), fmtBool(true, locale));
  pushDiff(diffs, notifScope, L('最短提醒时长', 'Min duration'), `${notifCfg.antiSpam.minDurationSec}s`, '30s');
  pushDiff(diffs, notifScope, L('合并窗口', 'Coalesce window'), `${notifCfg.antiSpam.coalesceWindowMs}ms`, '8000ms');
  pushDiff(diffs, notifScope, L('仅离开时远程推', 'Remote only when away'), fmtBool(notifCfg.antiSpam.remoteOnlyWhenAway, locale), fmtBool(true, locale));
  pushDiff(diffs, notifScope, L('子任务 / 定时提醒', 'Subtasks / Schedules'), `${fmtBool(notifCfg.scopes.assistantSubtasks, locale)} / ${fmtScheduledNotify(notifCfg.scopes.scheduledSessions, locale)}`, `${fmtBool(false, locale)} / ${fmtScheduledNotify('failed_only', locale)}`);

  const localScope = L('本机浏览器偏好', 'Local Browser');
  pushDiff(diffs, localScope, L('提示音', 'Alert sound'), fmtBool(localPrefs.soundEnabled, locale), fmtBool(false, locale));
  pushDiff(
    diffs,
    localScope,
    L('桌面弹窗时机', 'Popup timing'),
    localPrefs.popupWhen === 'background_only' ? L('仅后台时弹窗', 'Background only') : L('非当前会话即弹窗', 'Inactive session'),
    L('仅后台时弹窗', 'Background only')
  );

  const sideScope = L('侧边旁聊（/btw）', 'Side Chat (/btw)');
  pushDiff(
    diffs,
    sideScope,
    L('打开方式', 'Open mode'),
    sideChatCfg.openMode === 'side_pane' ? L('右侧副屏', 'Side pane') : L('切换会话', 'Switch session'),
    L('右侧副屏', 'Side pane')
  );
  pushDiff(
    diffs,
    sideScope,
    L('会话复用', 'Session reuse'),
    sideChatCfg.btwSessionReuse === 'reuse_latest' ? L('复用最近旁聊', 'Reuse latest') : L('每次新建', 'New session'),
    L('复用最近旁聊', 'Reuse latest')
  );

  return {
    preset,
    diffs,
    changedCount: diffs.filter(d => d.changed).length,
    canApply: true,
    notices
  };
}

export function readSettingsPresetUndo(storage?: Storage | null): SettingsPresetUndoRecord | null {
  const target = storage === undefined ? (typeof window !== 'undefined' ? window.localStorage : null) : storage;
  if (!target) return null;
  try {
    const raw = target.getItem(SETTINGS_PRESET_UNDO_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SettingsPresetUndoRecord>;
    if (parsed.version !== 1 || !parsed.presetId || !parsed.previous || !Array.isArray(parsed.presetNameBi)) {
      return null;
    }
    return parsed as SettingsPresetUndoRecord;
  } catch {
    return null;
  }
}

export function saveSettingsPresetUndo(record: SettingsPresetUndoRecord, storage?: Storage | null): void {
  const target = storage === undefined ? (typeof window !== 'undefined' ? window.localStorage : null) : storage;
  if (!target) return;
  try {
    target.setItem(SETTINGS_PRESET_UNDO_STORAGE_KEY, JSON.stringify(record));
  } catch {
    // 隐私模式下忽略存储异常
  }
}

export function clearSettingsPresetUndo(storage?: Storage | null): void {
  const target = storage === undefined ? (typeof window !== 'undefined' ? window.localStorage : null) : storage;
  if (!target) return;
  try {
    target.removeItem(SETTINGS_PRESET_UNDO_STORAGE_KEY);
  } catch {
    // ignore
  }
}

export interface ApplySettingsPresetResult {
  undoRecord: SettingsPresetUndoRecord;
  appliedScopes: string[];
  postNotices: SettingsPresetNotice[];
}

/**
 * 执行场景预设：
 * 1. 先抓取全部受影响配置的原值快照；
 * 2. 复用现有后端 API 与本机偏好存储落盘；
 * 3. 将完整回滚快照写入 localStorage（`agentdock:settings-preset-undo:v1`）。
 */
export async function applySettingsPreset(
  presetId: SettingsPresetId,
  ctx: SettingsPresetContext,
  options: {
    deps?: Partial<SettingsPresetApiDeps>;
    storage?: Storage | null;
    locale?: Locale;
    now?: () => string;
  } = {}
): Promise<ApplySettingsPresetResult> {
  const deps: SettingsPresetApiDeps = { ...DEFAULT_API_DEPS, ...(options.deps ?? {}) };
  const locale = options.locale ?? getCurrentLocale();
  const preview = previewSettingsPreset(presetId, ctx, locale);
  if (!preview.canApply) {
    throw new Error(preview.blockedReason ?? bi('当前预设尚不满足前置条件', 'Preset prerequisites are not met', locale));
  }

  const avatarCfg = ctx.larkAvatarConfig?.config;
  const notifCfg = ctx.notifications?.config ?? DEFAULT_SERVER_NOTIFICATION_CONFIG;
  const localPrefs = ctx.localNotifications ?? defaultLocalNotificationPrefs(false);
  const recoveryCfg = ctx.taskRecovery ?? DEFAULT_TASK_RECOVERY;
  const sideChatCfg = ctx.sideChat?.config ?? DEFAULT_SIDE_CHAT;
  const completeBots = getCompleteLarkBots(ctx.larkConfig);

  const previous: SettingsPresetUndoRecord['previous'] = {};
  const appliedScopes: string[] = [];

  if (presetId === 'unified-main') {
    if (avatarCfg && ctx.mainSessionId) {
      previous.larkAvatar = {
        messageRoute: avatarCfg.messageRoute ?? 'avatar',
        reactionTriggerRoute: avatarCfg.reactionTriggerRoute,
        reactionReplyEnabled: avatarCfg.reactionReplyEnabled ?? false,
        replyForwardMode: avatarCfg.replyForwardMode ?? 'final_only'
      };
      await deps.saveLarkAvatarConfig({
        messageRoute: 'main',
        reactionTriggerRoute: 'main',
        reactionReplyEnabled: true,
        replyForwardMode: 'final_only'
      });
      appliedScopes.push('lark-avatar');
    }

    previous.notifications = sanitizeNotificationConfigForSave(notifCfg);
    await deps.saveNotificationsConfig(
      sanitizeNotificationConfigForSave({
        ...notifCfg,
        enabled: true,
        scopes: {
          ...notifCfg.scopes,
          normalSessions: true,
          assistantSubtasks: false,
          scheduledSessions: 'failed_only'
        }
      })
    );
    appliedScopes.push('notifications');

    previous.taskRecovery = { ...recoveryCfg };
    await deps.saveTaskRecoveryConfig({
      mode: 'auto',
      windowMinutes: 15,
      maxAutoAttempts: 1,
      staggerSeconds: 3
    });
    appliedScopes.push('task-recovery');
  } else if (presetId === 'quiet-group') {
    if (completeBots.length > 0) {
      previous.larkBots = completeBots.map(bot => ({
        appId: bot.appId,
        defaultAgentId: bot.defaultAgentId,
        quietReply: Boolean(bot.quietReply),
        showQueuedCard: bot.showQueuedCard !== false,
        mentionOnProgressCard: bot.mentionOnProgressCard !== false,
        groupSessionScope: bot.groupSessionScope
      }));
      for (const bot of completeBots) {
        await deps.saveLarkConfig({
          stage: 'lark',
          originalAppId: bot.appId,
          appId: bot.appId,
          quietReply: true,
          showQueuedCard: false,
          mentionOnProgressCard: false
        });
        await deps.saveLarkConfig({
          stage: 'agent',
          originalAppId: bot.appId,
          ...(bot.defaultAgentId ? { defaultAgentId: bot.defaultAgentId } : {}),
          groupSessionScope: 'chat'
        });
      }
      appliedScopes.push('lark');
    }

    previous.notifications = sanitizeNotificationConfigForSave(notifCfg);
    await deps.saveNotificationsConfig(
      sanitizeNotificationConfigForSave({
        ...notifCfg,
        antiSpam: {
          ...notifCfg.antiSpam,
          minDurationSec: 10,
          coalesceWindowMs: 8000,
          remoteOnlyWhenAway: true
        },
        lark: {
          ...notifCfg.lark,
          skipOriginalLarkChat: true
        }
      })
    );
    appliedScopes.push('notifications');
  } else if (presetId === 'personal-avatar' && avatarCfg) {
    const prevTriggerEmojis = resolveLarkReactionTriggerEmojis(avatarCfg);
    previous.larkAvatar = {
      replyForwardMode: avatarCfg.replyForwardMode ?? 'final_only',
      messageRoute: avatarCfg.messageRoute ?? 'avatar',
      contextScope: avatarCfg.contextScope,
      emojiReactions: Boolean(avatarCfg.emojiReactions),
      reactionTriggerEnabled: Boolean(avatarCfg.reactionTriggerEnabled),
      reactionTriggerEmoji: avatarCfg.reactionTriggerEmoji,
      ...(prevTriggerEmojis.length > 0 || Array.isArray(avatarCfg.reactionTriggerEmojis)
        ? { reactionTriggerEmojis: prevTriggerEmojis }
        : {}),
      reactionReplyEnabled: Boolean(avatarCfg.reactionReplyEnabled),
      reactionReplyMode: avatarCfg.reactionReplyMode ?? 'reply'
    };
    await deps.saveLarkAvatarConfig({
      replyForwardMode: 'final_only',
      messageRoute: 'avatar',
      contextScope: 'anchor',
      emojiReactions: false,
      reactionTriggerEnabled: true,
      reactionTriggerEmoji: 'OK',
      reactionReplyEnabled: true,
      reactionReplyMode: 'reply'
    });
    appliedScopes.push('lark-avatar');
  } else if (presetId === 'focus-zero') {
    previous.notifications = sanitizeNotificationConfigForSave(notifCfg);
    await deps.saveNotificationsConfig(
      sanitizeNotificationConfigForSave({
        ...notifCfg,
        enabled: true,
        events: {
          completed: false,
          failed: true,
          waitingApproval: true
        },
        antiSpam: {
          ...notifCfg.antiSpam,
          minDurationSec: 30,
          coalesceWindowMs: 8000,
          remoteOnlyWhenAway: true
        },
        scopes: {
          normalSessions: true,
          assistantSubtasks: false,
          scheduledSessions: 'failed_only'
        }
      })
    );
    appliedScopes.push('notifications');

    previous.localNotifications = { ...localPrefs };
    deps.updateLocalNotifications(
      {
        soundEnabled: false,
        popupWhen: 'background_only'
      },
      options.storage
    );
    appliedScopes.push('local-notifications');

    previous.sideChat = { ...sideChatCfg };
    await deps.saveSideChatConfig({
      ...sideChatCfg,
      openMode: 'side_pane',
      btwSessionReuse: 'reuse_latest'
    });
    appliedScopes.push('side-chat');
  }

  const undoRecord: SettingsPresetUndoRecord = {
    version: 1,
    presetId,
    presetNameBi: preview.preset.nameBi,
    appliedAt: options.now ? options.now() : new Date().toISOString(),
    previous
  };
  saveSettingsPresetUndo(undoRecord, options.storage);

  return {
    undoRecord,
    appliedScopes,
    postNotices: preview.notices
  };
}

/**
 * 一键撤销最近一次场景预设，将所有已变更配置无损还原至应用前快照。
 */
export async function undoSettingsPreset(
  record: SettingsPresetUndoRecord,
  options: {
    deps?: Partial<SettingsPresetApiDeps>;
    storage?: Storage | null;
  } = {}
): Promise<string[]> {
  const deps: SettingsPresetApiDeps = { ...DEFAULT_API_DEPS, ...(options.deps ?? {}) };
  const restoredScopes: string[] = [];

  if (record.previous.larkAvatar) {
    await deps.saveLarkAvatarConfig(record.previous.larkAvatar);
    restoredScopes.push('lark-avatar');
  }

  if (record.previous.larkBots?.length) {
    for (const bot of record.previous.larkBots) {
      await deps.saveLarkConfig({
        stage: 'lark',
        originalAppId: bot.appId,
        appId: bot.appId,
        quietReply: bot.quietReply,
        showQueuedCard: bot.showQueuedCard,
        mentionOnProgressCard: bot.mentionOnProgressCard
      });
      await deps.saveLarkConfig({
        stage: 'agent',
        originalAppId: bot.appId,
        ...(bot.defaultAgentId ? { defaultAgentId: bot.defaultAgentId } : {}),
        groupSessionScope: bot.groupSessionScope
      });
    }
    restoredScopes.push('lark');
  }

  if (record.previous.notifications) {
    await deps.saveNotificationsConfig(sanitizeNotificationConfigForSave(record.previous.notifications));
    restoredScopes.push('notifications');
  }

  if (record.previous.localNotifications) {
    deps.updateLocalNotifications(record.previous.localNotifications, options.storage);
    restoredScopes.push('local-notifications');
  }

  if (record.previous.taskRecovery) {
    await deps.saveTaskRecoveryConfig(record.previous.taskRecovery);
    restoredScopes.push('task-recovery');
  }

  if (record.previous.sideChat) {
    await deps.saveSideChatConfig(record.previous.sideChat);
    restoredScopes.push('side-chat');
  }

  clearSettingsPresetUndo(options.storage);
  return restoredScopes;
}
