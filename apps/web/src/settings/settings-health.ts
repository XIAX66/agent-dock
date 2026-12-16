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
  status: 'ok' | 'blocker' | 'warn';
  summary: string;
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
      label: L('AI 助手可用性', 'AI Agent availability'),
      status: 'blocker',
      summary: L('0 个可用助手', '0 active agents')
    });
  } else {
    checks.push({
      id: 'CHK-01',
      label: L('AI 助手可用性', 'AI Agent availability'),
      status: 'ok',
      summary: L(`${activeAgents.length} 个助手已就绪`, `${activeAgents.length} agent(s) ready`)
    });
  }

  // CHK-02: 表情触发依赖至少一个已启用监听的飞书机器人长连接 (Issue #103)
  const chk02Fail = Boolean(avatarCfg?.reactionTriggerEnabled) && enabledLarkBots.length === 0;
  if (chk02Fail) {
    issues.push({
      id: 'CHK-02',
      severity: 'blocker',
      title: L('飞书「表情触发」缺少在线机器人长连接', 'Emoji Trigger needs an active Lark Bot listener'),
      description: L(
        '你已开启飞书分身的「表情触发任务」，但本机目前没有已启用监听的飞书机器人来接收表情事件，贴表情将不会有响应。',
        'Emoji Trigger is enabled on Lark Avatar, but no local Lark Bot long-connection is actively listening for reaction events, so reactions will silently fail.'
      ),
      primaryAction: {
        label: L('去开启飞书机器人', 'Configure Lark Bot'),
        kind: 'navigate',
        target: { category: 'lark', step: 1, fieldAnchor: 'lark-bot-connection' }
      },
      secondaryAction: {
        label: L('暂时关闭表情触发', 'Turn off trigger'),
        kind: 'navigate',
        target: {
          category: 'lark-avatar',
          subTab: 'settings',
          expandAdvancedGroup: 'reaction-trigger-advanced',
          fieldAnchor: 'reaction-trigger-enabled'
        }
      }
    });
    checks.push({
      id: 'CHK-02',
      label: L('表情触发事件通道', 'Emoji Trigger event channel'),
      status: 'blocker',
      summary: L('已开启表情触发，但无在线机器人监听', 'Trigger on, but 0 active bots')
    });
  } else {
    checks.push({
      id: 'CHK-02',
      label: L('表情触发事件通道', 'Emoji Trigger event channel'),
      status: 'ok',
      summary: avatarCfg?.reactionTriggerEnabled
        ? L(`已由 ${enabledLarkBots.length} 个在线机器人承接`, `Backed by ${enabledLarkBots.length} active bot(s)`)
        : L('未开启或通道正常', 'Off or channel ready')
    });
  }

  // CHK-03: 飞书分身或表情触发指向主会话，但当前尚未认领主会话 (Issue #104)
  const avatarPointsToMain =
    Boolean(avatarCfg) &&
    (avatarCfg!.messageRoute === 'main' ||
      (avatarCfg!.reactionTriggerEnabled !== false && avatarCfg!.reactionTriggerRoute === 'main'));
  const chk03Fail = avatarPointsToMain && !input.mainSessionId;
  if (chk03Fail) {
    issues.push({
      id: 'CHK-03',
      severity: 'blocker',
      title: L('飞书分身指向「汇入主会话」，但尚未认领主会话', 'Lark Avatar routes to Main Session, which is not adopted yet'),
      description: L(
        '当前分身对话或表情触发已配置为汇入主会话，请先一键认领主会话，或改回独立分身会话。',
        'Your Avatar messages or emoji triggers target the Main Session, but no Main Session is adopted yet. Adopt one now or switch back to an isolated Avatar session.'
      ),
      primaryAction: {
        label: L('立即认领主会话', 'Adopt Main Session'),
        kind: 'adopt-main'
      },
      secondaryAction: {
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
      label: L('主会话路由就绪态', 'Main Session route readiness'),
      status: 'blocker',
      summary: L('未认领主会话', 'Main Session not adopted')
    });
  } else {
    checks.push({
      id: 'CHK-03',
      label: L('主会话路由就绪态', 'Main Session route readiness'),
      status: 'ok',
      summary: input.mainSessionId
        ? L('主会话已认领就绪', 'Main Session active')
        : L('当前未强依赖主会话', 'No unfulfilled Main Session route')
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
      label: L('后台执行引擎运行时', 'Execution engine runtime'),
      status: 'blocker',
      summary: L('Herdr 未安装', 'Herdr binary missing')
    });
  } else {
    const engineName =
      input.engineOverview?.settings.defaultEngine === 'herder' ? 'Herdr' : 'Direct (ACPX)';
    checks.push({
      id: 'CHK-04',
      label: L('后台执行引擎运行时', 'Execution engine runtime'),
      status: 'ok',
      summary: L(`当前引擎：${engineName}`, `Engine: ${engineName}`)
    });
  }

  // CHK-05: 表情触发已开启，但「将结果发回飞书」未开启 (Issue #101/#105)
  const chk05Warn = Boolean(avatarCfg?.reactionTriggerEnabled) && !avatarCfg?.reactionReplyEnabled;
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
          category: 'lark-avatar',
          subTab: 'settings',
          expandAdvancedGroup: 'reaction-trigger-advanced',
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
      status: 'ok',
      summary: avatarCfg?.reactionTriggerEnabled
        ? L('已开启发回飞书', 'Replies post back to Lark')
        : L('未开启表情触发', 'Emoji Trigger off')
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
      label: L('飞书机器人两步配置完整性', 'Lark Bot setup completeness'),
      status: 'warn',
      summary: L(`「${incompleteBot.name || incompleteBot.appId}」待完善第 2 步`, `"${incompleteBot.name || incompleteBot.appId}" needs Step 2`)
    });
  } else {
    checks.push({
      id: 'CHK-06',
      label: L('飞书机器人两步配置完整性', 'Lark Bot setup completeness'),
      status: 'ok',
      summary:
        (input.larkConfig?.bots.length ?? 0) > 0
          ? L('已启用机器人配置完整', 'Active bots fully configured')
          : L('尚未添加飞书机器人', 'No bots added yet')
    });
  }

  // CHK-07: 未配置 LLM 模型接口（影响 AI 写作润色、AI 生成主题、AI 写正则）
  const chk07Warn = input.llm !== undefined && input.llm !== null && !input.llm.configured;
  if (chk07Warn) {
    issues.push({
      id: 'CHK-07',
      severity: 'warn',
      title: L('尚未配置 LLM 模型接口', 'LLM endpoint is not configured'),
      description: L(
        'AI 辅助写/润色提示词、AI 一句话生成主题与 AI 自动写群聊正则均依赖直连 LLM 模型接口。',
        'AI prompt polish, AI theme creation, and AI regex generation require a direct LLM endpoint.'
      ),
      primaryAction: {
        label: L('去配置 LLM 接口', 'Configure LLM'),
        kind: 'navigate',
        target: {
          category: 'models-engines',
          section: 'llm',
          fieldAnchor: 'llm-endpoint-form'
        }
      }
    });
    checks.push({
      id: 'CHK-07',
      label: L('AI 辅助模型接口（LLM）', 'AI Assist LLM endpoint'),
      status: 'warn',
      summary: L('未配置', 'Not configured')
    });
  } else {
    checks.push({
      id: 'CHK-07',
      label: L('AI 辅助模型接口（LLM）', 'AI Assist LLM endpoint'),
      status: 'ok',
      summary: input.llm?.model
        ? L(`已配置：${input.llm.model}`, `Configured: ${input.llm.model}`)
        : L('已就绪', 'Ready')
    });
  }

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
      label: L('飞书通知推送目标', 'Lark notification push target'),
      status: 'warn',
      summary: larkPushMissingBot
        ? L('缺少在线飞书机器人', 'No active Lark Bot')
        : L('未设置目标群 / 接收人', 'Missing target chat / recipient')
    });
  } else {
    checks.push({
      id: 'CHK-08',
      label: L('飞书通知推送目标', 'Lark notification push target'),
      status: 'ok',
      summary: larkPushEnabled
        ? L('推送通道与目标就绪', 'Push target ready')
        : L('未开启飞书推送', 'Lark push off')
    });
  }

  const blockers = issues.filter(i => i.severity === 'blocker');
  const warnings = issues.filter(i => i.severity === 'warn');
  const sortedIssues = [...blockers, ...warnings];
  const passedCount = checks.filter(c => c.status === 'ok').length;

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
