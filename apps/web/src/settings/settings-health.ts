import type { Locale } from '@agent-dock/agent-dock-shared';
import type {
  Agent,
  ExecutionEngineOverview,
  LarkAvatarConfigRecord,
  LarkAvatarStatus,
  LarkConfig,
  LlmEndpointState,
  NotificationConfigState
} from '../api';
import { bi, getCurrentLocale } from '../i18n';
import type { SettingsDeepLinkTarget } from './settings-context';

export type SettingsHealthCheckId =
  | 'CHK-01'
  | 'CHK-02'
  | 'CHK-03'
  | 'CHK-04'
  | 'CHK-05'
  | 'CHK-06'
  | 'CHK-07'
  | 'CHK-08';

export type SettingsHealthSeverity = 'blocker' | 'warn';

export interface SettingsHealthAction {
  label: string;
  kind: 'navigate' | 'adopt-main';
  target?: SettingsDeepLinkTarget;
}

export interface SettingsHealthIssue {
  id: SettingsHealthCheckId;
  severity: SettingsHealthSeverity;
  title: string;
  description: string;
  primaryAction: SettingsHealthAction;
  secondaryAction?: SettingsHealthAction;
}

export interface SettingsHealthCheckRecord {
  id: SettingsHealthCheckId;
  label: string;
  /**
   * 严格状态语义：
   * - `ok`：已配置且运行正常（绿色）
   * - `idle`：可选功能未配置/未开启（灰色中性，绝不标黄制造焦虑）
   * - `warn`：已启用但配置不完整或存在需处理的异常（黄色）
   * - `blocker`：阻塞核心使用或已开启功能故障（红色）
   */
  status: 'ok' | 'idle' | 'blocker' | 'warn';
  summary: string;
  action?: SettingsHealthAction;
}

export interface SettingsHealthReport {
  issues: SettingsHealthIssue[];
  blockers: SettingsHealthIssue[];
  warnings: SettingsHealthIssue[];
  checks: SettingsHealthCheckRecord[];
  status: 'healthy' | 'warn' | 'blocker';
  passedCount: number;
  totalCount: number;
}

export interface SettingsHealthInput {
  agents?: readonly Agent[];
  /** 数据尚未加载完成时传 false，避免误报「无可用助手」 */
  agentsLoaded?: boolean;
  larkConfig?: Pick<LarkConfig, 'bots' | 'listeningDisabled'> | null;
  larkAvatarConfig?: LarkAvatarConfigRecord | null;
  larkAvatarStatus?: Pick<LarkAvatarStatus, 'configured' | 'connected'> | null;
  mainSessionId?: string | null;
  engineOverview?: Pick<ExecutionEngineOverview, 'settings' | 'herderStatus'> | null;
  llm?: Pick<LlmEndpointState, 'configured' | 'model'> | null;
  notifications?: Pick<NotificationConfigState, 'config'> | null;
  locale?: Locale;
}

/**
 * 计算当前活跃/已启用监听的飞书机器人列表（尊重全局 --no-lark-listen 暂停状态）。
 */
export function getEnabledLarkBots(
  larkConfig?: Pick<LarkConfig, 'bots' | 'listeningDisabled'> | null
) {
  if (!larkConfig || larkConfig.listeningDisabled) return [];
  return larkConfig.bots.filter(bot => bot.listening || bot.activeListening);
}

/**
 * 实时前置依赖体检引擎（纯函数，零副作用，完全复用现有 React Query 缓存）。
 * 覆盖 CHK-01 ~ CHK-08 全部 8 项阻塞/告警规则，并返回精确深链修复动作。
 */
export function evaluateSettingsHealth(input: SettingsHealthInput): SettingsHealthReport {
  const locale = input.locale ?? getCurrentLocale();
  const L = (zh: string, en: string) => bi(zh, en, locale);

  const issues: SettingsHealthIssue[] = [];
  const checks: SettingsHealthCheckRecord[] = [];

  const activeAgents = (input.agents ?? []).filter(agent => !agent.disabled);
  const enabledLarkBots = getEnabledLarkBots(input.larkConfig);
  const avatarCfg = input.larkAvatarConfig?.config;
  const notifCfg = input.notifications?.config;

  // CHK-01: 至少有一个可用 AI 助手
  const chk01Fail = input.agentsLoaded !== false && activeAgents.length === 0;
  if (chk01Fail) {
    issues.push({
      id: 'CHK-01',
      severity: 'blocker',
      title: L('还没有可用的 AI 助手', 'No available AI Agent'),
      description: L(
        '当前没有处于启用状态的 CLI 助手，无法新建任务会话。请先启用或重新探测本地助手。',
        'No enabled CLI agent is available, so new sessions cannot start. Enable or re-probe your local agents.'
      ),
      primaryAction: {
        label: L('前往 AI 助手探测', 'Open Agents'),
        kind: 'navigate',
        target: { category: 'agents', fieldAnchor: 'agent-probe-btn' }
      }
    });
    checks.push({
      id: 'CHK-01',
      label: L('AI 助手', 'AI Agents'),
      status: 'blocker',
      summary: L('0 个可用', '0 available'),
      action: { label: L('前往配置', 'Configure'), kind: 'navigate', target: { category: 'agents', fieldAnchor: 'agent-probe-btn' } }
    });
  } else {
    checks.push({
      id: 'CHK-01',
      label: L('AI 助手', 'AI Agents'),
      status: 'ok',
      summary: L(`${activeAgents.length} 个可用`, `${activeAgents.length} ready`),
      action: { label: L('管理助手', 'Manage'), kind: 'navigate', target: { category: 'agents' } }
    });
  }

  // CHK-02: 表情触发依赖机器人自身 WS 长连接与表情回应开启（#159 机器人维度，兼容旧全局回退 #101/#103/#143）
  const allLarkBots = input.larkConfig?.bots ?? [];
  const hasPerBotReactionConfig = allLarkBots.some(bot => bot.reactionTrigger !== undefined);
  const perBotEnabledReactions = hasPerBotReactionConfig
    ? allLarkBots.filter(bot => bot.reactionTrigger?.enabled === true)
    : [];

  if (hasPerBotReactionConfig) {
    const offlineReactionBots = perBotEnabledReactions.filter(
      bot => input.larkConfig?.listeningDisabled || !bot.listening
    );
    const reactionOffBots = perBotEnabledReactions.filter(
      bot => !input.larkConfig?.listeningDisabled && bot.listening && bot.reactionResponseEnabled === false
    );
    const readyReactionBots = perBotEnabledReactions.filter(
      bot => !input.larkConfig?.listeningDisabled && bot.listening && bot.reactionResponseEnabled !== false
    );

    if (offlineReactionBots.length > 0 || reactionOffBots.length > 0) {
      const targetBot = reactionOffBots[0] ?? offlineReactionBots[0]!;
      const isReactionOff = reactionOffBots.length > 0;
      issues.push({
        id: 'CHK-02',
        severity: 'blocker',
        title: isReactionOff
          ? L(
              `机器人「${targetBot.name || targetBot.appId}」开启了表情触发，但关闭了「表情回应」`,
              `Bot "${targetBot.name || targetBot.appId}" has Emoji Trigger on, but Emoji Reactions off`
            )
          : L(
              `机器人「${targetBot.name || targetBot.appId}」开启了表情触发，但未开启监听`,
              `Bot "${targetBot.name || targetBot.appId}" has Emoji Trigger on, but listener is offline`
            ),
        description: isReactionOff
          ? L(
              '该机器人关闭了「表情回应」，入站表情事件会被直接忽略。请到监听链路面板一键开启或进入机器人设置恢复。',
              'Inbound reactions are ignored while Emoji Reactions is off. Restore it in Listener Links or Bot Settings.'
            )
          : L(
              '该机器人已开启表情触发，但长连接监听未开启或实例已禁用监听，贴表情将无法收到事件。',
              'Emoji Trigger is enabled on this bot, but its WebSocket listener is offline or disabled.'
            ),
        primaryAction: isReactionOff
          ? {
              label: L('去开启表情回应', 'Enable Emoji Reactions'),
              kind: 'navigate',
              target: {
                category: 'lark',
                itemId: targetBot.appId,
                step: 1,
                expandAdvancedGroup: 'lark-display-advanced',
                fieldAnchor: 'lark-reaction-confirmation'
              }
            }
          : {
              label: L('去监听链路恢复', 'Open Listener Links'),
              kind: 'navigate',
              target: {
                category: 'lark',
                subTab: 'listener-pipeline',
                fieldAnchor: 'lark-listener-pipeline'
              }
            },
        secondaryAction: {
          label: L('调整表情触发规则', 'Edit Emoji Trigger'),
          kind: 'navigate',
          target: {
            category: 'lark',
            subTab: 'reaction-trigger',
            itemId: targetBot.appId,
            fieldAnchor: 'reaction-trigger-enabled'
          }
        }
      });
      checks.push({
        id: 'CHK-02',
        label: L('表情触发事件通道', 'Emoji Trigger event channel'),
        status: 'blocker',
        summary: isReactionOff
          ? L('机器人表情回应已关', 'Bot reactions off')
          : L('已启触发机器人未在线监听', 'Trigger bot listener offline'),
        action: { label: L('去处理', 'Fix'), kind: 'navigate', target: { category: 'lark', subTab: 'reaction-trigger' } }
      });
    } else {
      checks.push({
        id: 'CHK-02',
        label: L('表情触发事件通道', 'Emoji Trigger event channel'),
        status: perBotEnabledReactions.length > 0 ? 'ok' : 'idle',
        summary: perBotEnabledReactions.length > 0
          ? L(
              `${readyReactionBots.length} 个机器人已启表情触发且在线`,
              `${readyReactionBots.length} bot(s) active with Emoji Trigger`
            )
          : L('未开启', 'Off'),
        action: { label: L('查看', 'Open'), kind: 'navigate', target: { category: 'lark', subTab: 'reaction-trigger' } }
      });
    }
  } else {
  const boundReactionBotIds = avatarCfg?.reactionTriggerBotAppIds ?? [];
  const boundLarkBots = boundReactionBotIds.length > 0
    ? allLarkBots.filter(bot => boundReactionBotIds.includes(bot.appId))
    : enabledLarkBots;
  const boundEnabledLarkBots = boundReactionBotIds.length > 0
    ? enabledLarkBots.filter(bot => boundReactionBotIds.includes(bot.appId))
    : enabledLarkBots;
  const boundReactionReadyBots = boundEnabledLarkBots.filter(bot => bot.reactionResponseEnabled !== false);
  const reactionOn = Boolean(avatarCfg?.reactionTriggerEnabled);
  const avatarListeningPausedForReaction = reactionOn && avatarCfg?.listening === false;
  const boundMissing = reactionOn && boundReactionBotIds.length > 0 && boundLarkBots.length === 0;
  const boundOffline = reactionOn && boundReactionBotIds.length > 0 && boundLarkBots.length > 0 && boundEnabledLarkBots.length === 0;
  const boundReactionOff = reactionOn && boundEnabledLarkBots.length > 0 && boundReactionReadyBots.length === 0;
  const noEnabledBotForReaction = reactionOn && enabledLarkBots.length === 0;
  const unboundMultiBotWarn = reactionOn && boundReactionBotIds.length === 0 && boundReactionReadyBots.length > 1;
  const chk02Blocker = noEnabledBotForReaction || boundMissing || boundOffline || boundReactionOff;

  if (chk02Blocker) {
    const title = boundMissing
      ? L('表情触发绑定的飞书机器人不存在', 'Bound Lark Bot for Emoji Trigger is missing')
      : boundReactionOff
        ? L('表情触发监听机器人关闭了「表情回应」', 'Emoji Trigger listener bot has Emoji Reactions turned off')
        : boundOffline
          ? L('表情触发绑定的飞书机器人未开启监听', 'Bound Lark Bot for Emoji Trigger is offline')
          : L('飞书「表情触发」缺少在线机器人长连接', 'Emoji Trigger needs an active Lark Bot listener');
    const description = boundMissing
      ? L(
          '表情触发绑定的飞书机器人已被移除，请在「飞书机器人 › 表情触发」重新选择监听机器人。',
          'The Lark Bot bound to Emoji Trigger no longer exists. Re-select a listening bot in Lark Bots › Emoji Trigger.'
        )
      : boundReactionOff
        ? L(
            '负责接收表情事件的机器人已关闭「表情回应」，入站表情会被直接忽略。请到飞书机器人回复风格中重新开启。',
            'The bot receiving reaction events has Emoji Reactions disabled, so inbound reactions are ignored. Re-enable it in Lark Bot settings.'
          )
        : boundOffline
          ? L(
              '你已为表情触发绑定了指定机器人，但它当前未开启消息监听，贴表情将不会收到事件。',
              'The bound Lark Bot for Emoji Trigger does not have listening enabled, so reactions will not arrive.'
            )
          : L(
              '你已开启飞书机器人的「表情触发任务」，但本机目前没有已启用监听的飞书机器人来接收表情事件，贴表情将不会有响应。',
              'Emoji Trigger is enabled, but no local Lark Bot long-connection is actively listening for reaction events, so reactions will silently fail.'
            );
    issues.push({
      id: 'CHK-02',
      severity: 'blocker',
      title,
      description,
      primaryAction: boundMissing
        ? {
            label: L('重新绑定机器人', 'Rebind Listener Bot'),
            kind: 'navigate',
            target: {
              category: 'lark',
              subTab: 'reaction-trigger',
              fieldAnchor: 'reaction-trigger-bots'
            }
          }
        : boundReactionOff
          ? {
              label: L('去开启表情回应', 'Enable Emoji Reactions'),
              kind: 'navigate',
              target: {
                category: 'lark',
                itemId: boundEnabledLarkBots[0]?.appId,
                step: 1,
                expandAdvancedGroup: 'lark-display-advanced',
                fieldAnchor: 'lark-reaction-confirmation'
              }
            }
          : {
              label: L('去开启飞书机器人', 'Configure Lark Bot'),
              kind: 'navigate',
              target: {
                category: 'lark',
                ...(boundLarkBots[0]?.appId ? { itemId: boundLarkBots[0].appId } : {}),
                step: 1,
                fieldAnchor: 'lark-bot-connection'
              }
            },
      secondaryAction: {
        label: L('前往表情触发设置', 'Open Emoji Trigger'),
        kind: 'navigate',
        target: {
          category: 'lark',
          subTab: 'reaction-trigger',
          expandAdvancedGroup: 'reaction-trigger-advanced',
          fieldAnchor: 'reaction-trigger-enabled'
        }
      }
    });
    checks.push({
      id: 'CHK-02',
      label: L('表情触发事件通道', 'Emoji Trigger event channel'),
      status: 'blocker',
      summary: boundMissing
        ? L('绑定机器人缺失', 'Bound bot missing')
        : boundReactionOff
          ? L('监听机器人表情回应已关', 'Listener bot reactions off')
          : boundOffline
            ? L('绑定机器人未开启监听', 'Bound bot offline')
            : L('已开启表情触发，但无在线机器人监听', 'Trigger on, but 0 active bots')
    });
  } else if (avatarListeningPausedForReaction || unboundMultiBotWarn) {
    issues.push({
      id: 'CHK-02',
      severity: 'warn',
      title: avatarListeningPausedForReaction
        ? L('表情触发事件接收已暂停', 'Emoji Trigger dispatch is paused')
        : L('本机多个机器人都在监听表情，建议绑定指定机器人', 'Multiple bots receive reactions — bind a specific bot'),
      description: avatarListeningPausedForReaction
        ? L(
            '你已开启表情触发，但监听总开关当前处于暂停状态，收到的表情事件会被跳过。可在「飞书机器人 › 表情触发」一键恢复。',
            'Emoji Trigger is enabled, but listening is currently paused so inbound reactions are skipped. Resume it in Lark Bots › Emoji Trigger.'
          )
        : L(
            `当前有 ${boundReactionReadyBots.length} 个在线机器人同时接收表情事件。建议在「飞书机器人 › 表情触发」显式绑定单个监听 Bot，或确认多机器人定向/选择卡策略。`,
            `${boundReactionReadyBots.length} active bots receive reaction events simultaneously. Bind a specific listener bot or verify multi-bot arbitration in Lark Bots › Emoji Trigger.`
          ),
      primaryAction: {
        label: avatarListeningPausedForReaction ? L('去恢复监听', 'Resume Listener') : L('绑定监听机器人', 'Bind Listener Bot'),
        kind: 'navigate',
        target: {
          category: 'lark',
          subTab: 'reaction-trigger',
          fieldAnchor: avatarListeningPausedForReaction ? 'reaction-trigger-enabled' : 'reaction-trigger-bots'
        }
      }
    });
    checks.push({
      id: 'CHK-02',
      label: L('表情触发事件通道', 'Emoji Trigger event channel'),
      status: 'warn',
      summary: avatarListeningPausedForReaction
        ? L('监听已暂停', 'Listener paused')
        : L(`${boundReactionReadyBots.length} 个机器人未绑定（建议指定）`, `${boundReactionReadyBots.length} bots unbound`)
    });
  } else {
    checks.push({
      id: 'CHK-02',
      label: L('表情触发事件通道', 'Emoji Trigger event channel'),
      status: reactionOn ? 'ok' : 'idle',
      summary: reactionOn
        ? L(
            boundReactionBotIds.length > 0
              ? `已绑定 ${boundReactionReadyBots.length} 个在线机器人`
              : `已由 ${boundReactionReadyBots.length} 个在线机器人承接`,
            boundReactionBotIds.length > 0
              ? `Bound to ${boundReactionReadyBots.length} active bot(s)`
              : `Backed by ${boundReactionReadyBots.length} active bot(s)`
          )
        : L('未开启', 'Off'),
      action: { label: L('查看', 'Open'), kind: 'navigate', target: { category: 'lark', subTab: 'reaction-trigger' } }
    });
  }
  }

  // CHK-03: 飞书分身、表情触发或飞书机器人指向主会话，但当前尚未认领主会话 (Issue #104/#143/#159/#167)
  const avatarWakeCommands = Array.isArray(avatarCfg?.wakeCommands) ? avatarCfg!.wakeCommands : [];
  const avatarMessagePointsToMain = Boolean(avatarCfg) && (
    avatarWakeCommands.length > 0
      ? avatarWakeCommands.some(cmd => cmd.enabled !== false && (cmd.messageRoute ?? avatarCfg!.messageRoute) === 'main')
      : avatarCfg!.messageRoute === 'main'
  );
  const reactionPointsToMain = hasPerBotReactionConfig
    ? perBotEnabledReactions.some(bot => bot.reactionTrigger?.route === 'main')
    : Boolean(avatarCfg) && avatarCfg!.reactionTriggerEnabled === true && avatarCfg!.reactionTriggerRoute === 'main';
  const avatarOrReactionPointsToMain = avatarMessagePointsToMain || reactionPointsToMain;
  const mainRoutedBot = enabledLarkBots.find(bot => bot.sessionRoute === 'main');
  const chk03Fail = (avatarOrReactionPointsToMain || Boolean(mainRoutedBot)) && !input.mainSessionId;
  if (chk03Fail) {
    const botOnly = !avatarOrReactionPointsToMain && Boolean(mainRoutedBot);
    const reactionOnly = !avatarMessagePointsToMain && reactionPointsToMain;
    const botReject = botOnly && mainRoutedBot!.mainRouteFallback === 'reject';
    const severity: SettingsHealthSeverity = avatarOrReactionPointsToMain || botReject ? 'blocker' : 'warn';
    issues.push({
      id: 'CHK-03',
      severity,
      title: botOnly
        ? L(
            `飞书机器人「${mainRoutedBot!.name || mainRoutedBot!.appId}」指向主会话，但尚未认领主会话`,
            `Lark Bot "${mainRoutedBot!.name || mainRoutedBot!.appId}" routes to Main Session, which is not adopted yet`
          )
        : reactionOnly
          ? L('飞书表情触发指向「汇入主会话」，但尚未认领主会话', 'Lark Emoji Trigger routes to Main Session, which is not adopted yet')
          : L('飞书分身指向「汇入主会话」，但尚未认领主会话', 'Lark Avatar routes to Main Session, which is not adopted yet'),
      description: botOnly
        ? botReject
          ? L(
              '该机器人配置了「发送给主会话」且无主会话时直接拒绝，请先认领主会话或将回退策略改为自动回退独立会话。',
              'This bot routes to Main Session and rejects turns when no Main Session is active. Adopt a Main Session or switch fallback to isolated session.'
            )
          : L(
              '该机器人配置了「发送给主会话」，当前未认领主会话时会自动回退到独立会话；认领主会话后即可汇入主会话。',
              'This bot routes to Main Session and currently falls back to isolated sessions until you adopt a Main Session.'
            )
        : reactionOnly
          ? L(
              '当前表情触发默认路由为汇入主会话，请先一键认领主会话，或到「飞书机器人 › 表情触发」改用独立轮次/先询问。',
              'Emoji Trigger currently routes to Main Session, but no Main Session is adopted yet. Adopt one now or switch to Independent / Ask in Lark Bots › Emoji Trigger.'
            )
          : L(
              '当前分身对话或表情触发已配置为汇入主会话，请先一键认领主会话，或改回独立分身会话。',
              'Your Avatar messages or emoji triggers target the Main Session, but no Main Session is adopted yet. Adopt one now or switch back to an isolated Avatar session.'
            ),
      primaryAction: {
        label: L('立即认领主会话', 'Adopt Main Session'),
        kind: 'adopt-main'
      },
      secondaryAction: botOnly
        ? {
            label: L('调整机器人会话路由', 'Edit Bot Session Route'),
            kind: 'navigate',
            target: {
              category: 'lark',
              itemId: mainRoutedBot!.appId,
              step: 2,
              fieldAnchor: 'lark-session-route'
            }
          }
        : reactionOnly
          ? {
              label: L('调整表情触发路由', 'Edit Emoji Trigger Route'),
              kind: 'navigate',
              target: {
                category: 'lark',
                subTab: 'reaction-trigger',
                expandAdvancedGroup: 'reaction-trigger-advanced',
                fieldAnchor: 'reaction-trigger-advanced'
              }
            }
          : {
              label: L('改回独立会话', 'Switch to Avatar session'),
              kind: 'navigate',
              target: {
                category: 'lark-avatar',
                subTab: 'settings',
                fieldAnchor: 'message-route'
              }
            }
    });
    checks.push({
      id: 'CHK-03',
      label: L('主会话', 'Main Session'),
      status: severity,
      summary: L('未认领', 'Not adopted'),
      action: { label: L('立即认领', 'Adopt'), kind: 'adopt-main' }
    });
  } else {
    checks.push({
      id: 'CHK-03',
      label: L('主会话', 'Main Session'),
      status: input.mainSessionId ? 'ok' : 'idle',
      summary: input.mainSessionId
        ? L('已认领', 'Active')
        : L('未认领', 'Not adopted'),
      action: input.mainSessionId
        ? { label: L('查看设置', 'Settings'), kind: 'navigate', target: { category: 'automation' } }
        : { label: L('去认领', 'Adopt'), kind: 'adopt-main' }
    });
  }

  // CHK-04: 默认执行引擎设为 Herdr 但本机未安装 Herdr 二进制
  const chk04Fail =
    input.engineOverview?.settings.defaultEngine === 'herder' &&
    !input.engineOverview.herderStatus?.binaryFound;
  if (chk04Fail) {
    issues.push({
      id: 'CHK-04',
      severity: 'blocker',
      title: L('默认执行引擎 Herdr 尚未安装', 'Default execution engine Herdr is not installed'),
      description: L(
        '全局默认执行引擎当前设为 Herdr，但本机未找到 Herdr 可执行文件，新建会话将会报错失败。',
        'The global default engine is set to Herdr, but the Herdr binary is missing on this machine. New sessions will fail until installed or switched to Direct.'
      ),
      primaryAction: {
        label: L('一键安装或切回直连', 'Install or switch to Direct'),
        kind: 'navigate',
        target: {
          category: 'models-engines',
          section: 'engines',
          fieldAnchor: 'execution-engine-default'
        }
      }
    });
    checks.push({
      id: 'CHK-04',
      label: L('执行引擎', 'Execution Engine'),
      status: 'blocker',
      summary: L('Herdr 未安装', 'Herdr missing'),
      action: { label: L('去处理', 'Fix'), kind: 'navigate', target: { category: 'models-engines', section: 'engines', fieldAnchor: 'execution-engine-default' } }
    });
  } else {
    const engineName =
      input.engineOverview?.settings.defaultEngine === 'herder' ? 'Herdr' : 'Direct';
    checks.push({
      id: 'CHK-04',
      label: L('执行引擎', 'Execution Engine'),
      status: 'ok',
      summary: engineName,
      action: { label: L('配置', 'Configure'), kind: 'navigate', target: { category: 'models-engines', section: 'engines' } }
    });
  }

  // CHK-05: 表情触发已开启，但「将结果发回飞书」未开启 (Issue #101/#105/#159)
  const perBotNoReply = hasPerBotReactionConfig
    ? perBotEnabledReactions.find(bot => !bot.reactionTrigger?.replyEnabled)
    : undefined;
  const anyReactionTriggerActive = hasPerBotReactionConfig
    ? perBotEnabledReactions.length > 0
    : Boolean(avatarCfg?.reactionTriggerEnabled);
  const chk05Warn = hasPerBotReactionConfig
    ? Boolean(perBotNoReply)
    : Boolean(avatarCfg?.reactionTriggerEnabled) && !avatarCfg?.reactionReplyEnabled;
  if (chk05Warn) {
    issues.push({
      id: 'CHK-05',
      severity: 'warn',
      title: L('表情触发已开启，但未打开「回复发回飞书」', 'Emoji Trigger is on, but replies are not sent back to Lark'),
      description: L(
        '贴表情触发任务后，AI 执行结果只会留在本地 AgentDock，不会自动回复到原飞书消息。',
        'Tasks triggered by emoji reactions will finish locally in AgentDock without posting the answer back to Lark.'
      ),
      primaryAction: {
        label: L('前往开启回发开关', 'Enable reply back'),
        kind: 'navigate',
        target: {
          category: 'lark',
          subTab: 'reaction-trigger',
          ...(perBotNoReply ? { itemId: perBotNoReply.appId } : {}),
          fieldAnchor: 'reaction-reply-enabled'
        }
      }
    });
    checks.push({
      id: 'CHK-05',
      label: L('表情触发回复回传', 'Emoji Trigger reply forwarding'),
      status: 'warn',
      summary: L('仅本地留存，未发回飞书', 'Local only — not sent to Lark')
    });
  } else {
    checks.push({
      id: 'CHK-05',
      label: L('表情触发回复回传', 'Emoji Trigger reply forwarding'),
      status: anyReactionTriggerActive ? 'ok' : 'idle',
      summary: anyReactionTriggerActive
        ? L('已开启发回飞书', 'Replies post back to Lark')
        : L('未开启', 'Off'),
      action: { label: L('查看', 'Open'), kind: 'navigate', target: { category: 'lark', subTab: 'reaction-trigger' } }
    });
  }

  // CHK-06: 有已启用飞书机器人尚未完成第 2 步默认 Agent 绑定
  const incompleteBot = (input.larkConfig?.bots ?? []).find(
    bot => (bot.listening || bot.activeListening) && !bot.setupComplete
  );
  if (incompleteBot) {
    issues.push({
      id: 'CHK-06',
      severity: 'warn',
      title: L(
        `飞书机器人「${incompleteBot.name || incompleteBot.appId}」尚未绑定默认 Agent`,
        `Lark Bot "${incompleteBot.name || incompleteBot.appId}" is missing Step 2 Agent setup`
      ),
      description: L(
        '该机器人已完成连接配置，但第 2 步默认 AI 助手尚未完善，收到群聊或私聊消息时无法自动回复。',
        'This bot is connected, but its default AI Agent in Step 2 is incomplete, so it cannot reply to incoming messages yet.'
      ),
      primaryAction: {
        label: L('去第 2 步完善绑定', 'Complete Step 2'),
        kind: 'navigate',
        target: {
          category: 'lark',
          itemId: incompleteBot.appId,
          step: 2,
          fieldAnchor: 'lark-default-agent'
        }
      }
    });
    checks.push({
      id: 'CHK-06',
      label: L('飞书机器人', 'Lark Bots'),
      status: 'warn',
      summary: L(`「${incompleteBot.name || incompleteBot.appId}」待完善第 2 步`, `"${incompleteBot.name || incompleteBot.appId}" needs Step 2`),
      action: { label: L('去完善', 'Complete'), kind: 'navigate', target: { category: 'lark', itemId: incompleteBot.appId, step: 2, fieldAnchor: 'lark-default-agent' } }
    });
  } else {
    const totalBots = input.larkConfig?.bots.length ?? 0;
    checks.push({
      id: 'CHK-06',
      label: L('飞书机器人', 'Lark Bots'),
      status: enabledLarkBots.length > 0 ? 'ok' : 'idle',
      summary: enabledLarkBots.length > 0
        ? L(`${enabledLarkBots.length} 个在线`, `${enabledLarkBots.length} online`)
        : totalBots > 0
          ? L(`${totalBots} 个已配 · 未监听`, `${totalBots} configured · idle`)
          : L('未配置', 'Not configured'),
      action: { label: L('管理', 'Manage'), kind: 'navigate', target: { category: 'lark' } }
    });
  }

  // CHK-07: 辅助 LLM 接口为可选增强能力（AI 润色、AI 生成主题/正则）；未配置属于正常中性态，绝不标黄告警
  const llmConfigured = Boolean(input.llm?.configured);
  checks.push({
    id: 'CHK-07',
    label: L('辅助模型接口（LLM）', 'AI Assist LLM'),
    status: llmConfigured ? 'ok' : 'idle',
    summary: llmConfigured
      ? (input.llm?.model || L('已配置', 'Configured'))
      : L('未配置', 'Not configured'),
    action: {
      label: llmConfigured ? L('查看', 'Configure') : L('去配置', 'Set up'),
      kind: 'navigate',
      target: {
        category: 'models-engines',
        section: 'llm',
        fieldAnchor: 'llm-endpoint-form'
      }
    }
  });

  // CHK-08: 通知已开启飞书推送，但缺少目标群/接收人或无在线飞书机器人
  const larkPushEnabled = Boolean(notifCfg?.enabled && notifCfg.lark.enabled);
  const larkPushMissingTarget =
    larkPushEnabled &&
    ((notifCfg!.lark.mode === 'chat' || notifCfg!.lark.mode === 'direct_user') &&
      !notifCfg!.lark.fallbackReceiveId?.trim());
  const larkPushMissingBot = larkPushEnabled && enabledLarkBots.length === 0;
  const chk08Warn = larkPushMissingTarget || larkPushMissingBot;
  if (chk08Warn) {
    issues.push({
      id: 'CHK-08',
      severity: 'warn',
      title: L('飞书通知推送缺少目标群或在线机器人', 'Lark push alerts missing target chat or active bot'),
      description: larkPushMissingBot
        ? L(
            '消息提醒已开启飞书推送，但当前没有已启用监听的飞书机器人，通知无法发出。',
            'Lark push notifications are enabled, but no active Lark Bot is configured to deliver them.'
          )
        : L(
            '消息提醒已开启飞书推送，但尚未选择目标群聊或填写接收人 ID（oc_ / ou_）。',
            'Lark push notifications are enabled, but no target group chat or recipient ID is selected.'
          ),
      primaryAction: {
        label: L('去完善飞书推送', 'Fix Lark Push'),
        kind: 'navigate',
        target: {
          category: 'notifications',
          section: 'notifications-lark',
          fieldAnchor: 'notifications-lark-push'
        }
      },
      ...(larkPushMissingBot
        ? {
            secondaryAction: {
              label: L('去配置飞书机器人', 'Configure Lark Bot'),
              kind: 'navigate' as const,
              target: { category: 'lark' as const, step: 1 as const }
            }
          }
        : {})
    });
    checks.push({
      id: 'CHK-08',
      label: L('飞书通知推送', 'Lark Push Alerts'),
      status: 'warn',
      summary: larkPushMissingBot
        ? L('缺少在线飞书机器人', 'No active Lark Bot')
        : L('未设置目标群 / 接收人', 'Missing target chat / recipient'),
      action: { label: L('去处理', 'Fix'), kind: 'navigate', target: { category: 'notifications', section: 'notifications-lark', fieldAnchor: 'notifications-lark-push' } }
    });
  } else {
    checks.push({
      id: 'CHK-08',
      label: L('飞书通知推送', 'Lark Push Alerts'),
      status: larkPushEnabled ? 'ok' : 'idle',
      summary: larkPushEnabled
        ? L('已开启', 'Enabled')
        : L('未开启', 'Off'),
      action: { label: L('设置', 'Configure'), kind: 'navigate', target: { category: 'notifications', section: 'notifications-lark' } }
    });
  }

  const blockers = issues.filter(i => i.severity === 'blocker');
  const warnings = issues.filter(i => i.severity === 'warn');
  const sortedIssues = [...blockers, ...warnings];
  const passedCount = checks.filter(c => c.status === 'ok' || c.status === 'idle').length;

  return {
    issues: sortedIssues,
    blockers,
    warnings,
    checks,
    status: blockers.length > 0 ? 'blocker' : warnings.length > 0 ? 'warn' : 'healthy',
    passedCount,
    totalCount: checks.length
  };
}
