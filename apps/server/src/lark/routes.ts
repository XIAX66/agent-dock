import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { registerApp as larkRegisterApp } from './sdk.js';
import {
  BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
  cleanChatName,
  defaultOutputPluginRegistry,
  formatLarkListeningDisabledError,
  normalizeOutputPluginId,
  validateHighRiskPattern,
  type AgentRepository,
  type ChannelMappingRepository,
  type ConfigRepository,
  type StartupFlagSource
} from '@agent-dock/agent-dock-shared';
import type { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import {
  buildChoiceResolvedCard,
  buildInteractionSourceLarkBadge,
  buildLarkApiSourceBadge,
  buildLarkOriginSourceBadge,
  createLarkCardService,
  createMainSessionRunningTasksProvider,
  ensureLarkCardUpdateMulti,
  LarkServiceError,
  larkConfigurationStatus,
  resolveRunningTasksSafely,
  updateInteractiveCardWithRetry,
  withLarkCardRunningTasks,
  withLarkCardSourceBadge,
  type LarkBotConfigInput,
  type LarkCardService,
  type LarkRunningTasksProvider,
  type LarkSendInput,
  type LarkUpdateInput
} from './service.js';
import { getActiveServerLocale } from '../locale-service.js';
import { sleep } from '../daemon/time.js';
import { parseLarkMessageContent } from './message-content.js';
import { isLarkOpenApiPermissionError, isLarkOperatorAllowed, type OperatorAccessInput } from './access-config.js';
import {
  normalizeLarkClientAssertionConfig,
  normalizeLarkEndpointUrl,
  resolveLarkAuthMode,
  toLarkBotAuthInput,
  type LarkAuthMode,
  type LarkClientAssertionConfigInput
} from './auth.js';
import {
  ackLarkGroupToolsMigrationNotice,
  applyReactionTriggerToBots,
  defaultHighRiskPattern,
  defaultLarkGroupToolsAllowSend,
  defaultLarkGroupToolsEnabled,
  deleteLarkConfig,
  migrateLarkGroupToolsDefaultOn,
  migrateLarkReactionTriggerConfig,
  normalizeLarkTurnSyncConfig,
  publicLarkConfigs,
  readLarkConfig,
  readLarkConfigs,
  readLarkGroupToolsMigrationNotice,
  readLarkReactionTriggerMigrationState,
  readReactionTriggerAuditLog,
  recordReactionTriggerAudit,
  resolveEffectiveBotReactionTriggerConfig,
  saveLarkConfig,
  toReactionTriggerSettings,
  updateBotReactionTrigger,
  type LarkBotReactionTriggerConfigInput,
  type LarkTurnSyncConfigInput,
  type SaveLarkConfigInput,
  type StoredLarkConfig
} from './config.js';
import { reactionTriggerAuditSummary } from './reaction-trigger-config.js';
import { handleLarkReactionTriggerCardAction, isLarkReactionTriggerCardAction } from './reaction-trigger-command.js';
import { matchReactionTriggerEmoji } from '../lark-avatar/reaction-trigger.js';
import { DEFAULT_POST_CALLBACK_CARD_PATCH_DELAY_MS, LarkLongConnectionListenerPool, LarkMessageCoordinator, larkHandoverChannel, parseLarkReactionEvent, type LarkListenerPool, type LarkMessageEvent, type LarkProjectContext, type LarkReactionEvent } from './listener.js';
import { LarkProjectBindingService } from './project-binding.js';
import type { ProjectSummaryService } from '../project-summary/service.js';
import {
  buildBotMessageReactionConfirmationPrompts,
  evaluateReactionConfirmationPreflight,
  larkReactionConfirmChannel,
  larkReactionConfirmClientMessageId,
  resolveReactionActorName,
  sendReactionConfirmationAck,
  type LarkReactionConfirmationResult
} from './reaction-confirmation.js';
import {
  createLarkSessionBindingLookup,
  parseHandoverMappingExtra,
  rewriteHandoverMappingSession,
  saveSessionTurnSyncOverride
} from './handover-binding.js';
import {
  normalizeLarkMentionOpenId,
  readLarkSessionInitiator,
  resolveLarkMentionOpenId,
  shouldMentionLarkCard,
  withLarkCardMention
} from './mention.js';
import { LarkTurnTracker } from './turn-tracker.js';
import { LarkTurnSyncService } from './turn-sync.js';
import { LARK_ASK_CARD_CHANNEL } from './ask-user-question-card.js';
import {
  defaultLarkOutputPluginAdapterRegistry,
  LARK_OUTPUT_PLUGIN_CARD_CHANNEL,
  type LarkOutputPluginAdapterRegistry,
  type PersistedLarkOutputPluginCard
} from './output-plugins/index.js';
import type { AskUserQuestionService } from '../ask-user-question.js';
import type { OutputPluginService } from '../output-plugins/service.js';
import { LarkBotChatCache, registerLarkRegexTriggerRoutes } from './regex-triggers.js';
import { LarkWatchService, registerLarkWatchRoutes } from './watch/index.js';
import type { LlmEndpointService } from '../llm/service.js';
import type {
  LarkAvatarService,
  LarkReactionBindingState,
  LarkReactionBotCoverage,
  LarkReactionBotRuntimeContext,
  LarkReactionPort,
  LarkReactionSourceStatus
} from '../lark-avatar/service.js';
import type { LarkChatMessage } from './service.js';
import { installLarkHook, larkHookStatus } from './security-hooks.js';
import { registerLarkAgentToolRoutes } from './agent-tools-routes.js';
import type { LarkAgentToolsService } from './agent-tools.js';
import type { AssistantService } from '../assistant/service.js';
import {
  buildTaskRecoveryConfirmCard,
  buildTaskRecoveryResolvedCard,
  createTaskRecoveryLarkCardId,
  type TaskRecoveryService
} from '../task-recovery/service.js';
import { isTaskRecoveryCardAction } from '../task-recovery/lark-card.js';
import {
  handoverGroupName, handoverKittenProfile, larkKittenAvatarPath, larkKittenCdnBaseEnv, larkKittenAvatarPublicUrl,
  readKittenAvatar, syncKittenBotProfile, type KittenBotSyncResult
} from './kitten-handover.js';
import { abortable } from '../abortable.js';
import { openSseStream } from '../sse-stream.js';

// 飞书一键创建应用的预设权限、事件和回调。
// 权限列表来自 AgentDock 文档「导入权限」，覆盖消息、卡片、通讯录、云文档、云盘等能力。
const LARK_ONECLICK_PRESET = {
  appPreset: {
    name: '{user} 的 AgentDock 智能助手',
    desc: '由 {user} 创建的 AgentDock 智能体，支持多 Agent 协作、飞书卡片交互和本地工具调用。'
  },
  addons: {
    preset: true,
    scopes: {
      tenant: [
        'application:app_slash_command:read',
        'application:app_slash_command:write',
        'application:application:self_manage',
        'application:bot.basic_info:read',
        'application:bot.menu:write',
        'cardkit:card:read',
        'cardkit:card:write',
        'contact:contact.base:readonly',
        'contact:user.base:readonly',
        'contact:user.email:readonly',
        'docs:document.comment:create',
        'docs:document.comment:delete',
        'docs:document.comment:read',
        'docs:document.comment:update',
        'docs:document.comment:write_only',
        'docx:document.block:convert',
        'docx:document:readonly',
        'docx:document:write_only',
        'drive:drive.metadata:readonly',
        'drive:file:download',
        'drive:file:upload',
        'im:chat.members:bot_access',
        'im:chat.members:read',
        'im:chat:create',
        'im:chat:read',
        'im:chat:update',
        'im:message.group_at_msg.include_bot:readonly',
        'im:message.group_at_msg:readonly',
        'im:message.group_msg',
        'im:message.p2p_msg:readonly',
        'im:message.pins:read',
        'im:message.pins:write_only',
        'im:message.reactions:read',
        'im:message.reactions:write_only',
        'im:message:readonly',
        'im:message:send_as_bot',
        'im:message:send_multi_users',
        'im:message:send_sys_msg',
        'im:message:update',
        'im:resource',
        'wiki:node:read'
      ],
      user: ['offline_access']
    },
    events: {
      items: {
        tenant: ['im.message.receive_v1', 'im.message.reaction.created_v1']
      }
    },
    callbacks: {
      items: ['card.action.trigger']
    }
  }
};

type LarkSendRequest = LarkSendInput & { bot?: LarkBotConfigInput; botAppId?: string };
type LarkUpdateRequest = LarkUpdateInput & { bot?: LarkBotConfigInput; botAppId?: string };
type SaveLarkConfigRequest = SaveLarkConfigInput;

export interface LarkRoutesOptions {
  env?: NodeJS.ProcessEnv;
  service?: LarkCardService;
  config?: ConfigRepository;
  agents?: AgentRepository;
  /** 主会话血缘：判断托管会话是不是当前小猫，并在交接后同步机器人资料。 */
  assistant?: AssistantService;
  cardMappings?: ChannelMappingRepository;
  fetcher?: typeof globalThis.fetch;
  listener?: LarkListenerPool;
  runtime?: AgentDockRuntime;
  listeningDisabled?: boolean;
  listeningDisabledSource?: StartupFlagSource;
  agentTools?: LarkAgentToolsService;
  registerApp?: typeof larkRegisterApp;
  registrationTimeoutMs?: number;
  /** AI 飞书替身：接收 reaction 事件、处理询问卡片上的路由选择。 */
  larkAvatar?: LarkAvatarService;
  /** 纯 XML 协议版 AskUserQuestion 兼容服务：双向同步飞书卡片与网页端作答状态。 */
  askUserQuestion?: AskUserQuestionService;
  /** 统一纯 XML 交互插件服务：支持全部内置及本地声明式插件的飞书双向卡片同步。 */
  outputPlugins?: OutputPluginService;
  /** 飞书插件卡片适配器注册表（默认包含 builtin:ask-user-question 及全部声明式插件适配器）。 */
  larkPluginAdapters?: LarkOutputPluginAdapterRegistry;
  /** 飞书轮次归属与同轮 group send 去重追踪器（与 agentTools / listener / turnSync 共享）。 */
  turnTracker?: LarkTurnTracker;
  /** 普通会话任务中断恢复服务：确认卡模式下负责投递飞书确认卡与处理按钮回调。 */
  taskRecovery?: TaskRecoveryService;
  /** 注册主会话交接/自愈后刷新飞书内存路由缓存的回调。 */
  onHandoverCacheSyncReady?: (sync: (change: { fromSessionIds: readonly string[]; toSessionId: string; chatIds?: readonly string[] }) => void) => void;
  /** 注册飞书子任务里程碑同步回调（供 AssistantService.onTaskMutated 转发）。 */
  onTaskMutatedHandlerReady?: (handler: (task: import('../assistant/types.js').AssistantTask) => void) => void;
  /** 可选覆盖：主会话飞书卡片在途进行中任务提供者（未传时自动基于 `assistant` 构造）。 */
  resolveRunningTasks?: LarkRunningTasksProvider;
  /** 可选活跃 SSE 响应集合，用于统一统计和 `preClose` 收口。 */
  streams?: Set<import('node:http').ServerResponse>;
  /** 仅隔离沙箱开启：注册 `/api/lark/reaction-confirm-test` 冒烟测试入口，正式实例始终关闭。 */
  allowReactionTest?: boolean;
  /** 平台 LLM 端点服务：供飞书智能值守向导生成草稿与 WatchLlmJudge 意图精判复用。 */
  llmService?: Pick<LlmEndpointService, 'endpoint' | 'run'>;
  /** 可选注入：飞书智能值守服务实例（便于单测替换）。 */
  watchService?: LarkWatchService;
  /** 可选项目总结看板服务：支持飞书 `/project summary` 及卡片刷新直接读取/刷新项目总结。 */
  projectSummaries?: ProjectSummaryService;
}

type ReactionChatInfo = { webChatId?: string; name?: string; type?: 'p2p' | 'group' | 'topic' | 'unknown' };

/**
 * 卡片按钮的权限入口。`card.action.trigger` 的 operator 只有 user_id/open_id/union_id，
 * 没有 operator_type，且卡片只能由终端用户点击：这里显式声明 `user` + `open_id`，
 * 让共享判定层在 230001 时 fail-closed，而不是靠“没传类型就放行”。
 */
export const authorizeCardOperator = (input: Omit<OperatorAccessInput, 'operatorType' | 'operatorIdentity'>) =>
  isLarkOperatorAllowed({ ...input, operatorType: 'user', operatorIdentity: 'open_id' });

/** 卡片 markdown 里只放纯文本摘要：用户消息不能改写卡片结构或插入链接。 */
export const escapeCardMarkdown = (value: string): string => value
  .replace(/[\r\n]+/g, ' ')
  .replace(/([\\`*_[\]<>~|#])/g, '\\$1')
  .trim();

/** 把 OpenAPI 消息转成替身侧的精简形态；正文按飞书消息类型解析成可读文本。 */
const toReactionMessage = async (
  item: LarkChatMessage,
  chatInfo?: ReactionChatInfo,
  log?: { warn(details: unknown, message?: string): void }
) => {
  if (!item.chatId) return undefined;
  const parsed = await parseLarkMessageContent(item.messageType, item.rawContent).catch(error => {
    log?.warn({ error, messageId: item.messageId, messageType: item.messageType }, '解析飞书消息正文失败，表情触发上下文按空正文处理');
    return { text: '' };
  });
  return {
    messageId: item.messageId,
    chatId: item.chatId,
    ...(chatInfo?.webChatId ? { webChatId: chatInfo.webChatId } : {}),
    ...(chatInfo?.name ? { chatName: chatInfo.name } : {}),
    ...(chatInfo?.type && chatInfo.type !== 'unknown' ? { chatType: chatInfo.type } : {}),
    ...(item.threadId ? { threadId: item.threadId } : {}),
    ...(item.sender.id ? { senderId: item.sender.id } : {}),
    ...(item.sender.name ? { senderName: item.sender.name } : {}),
    ...(item.sender.type ? { senderType: item.sender.type } : {}),
    ...(item.sender.idType ? { senderIdType: item.sender.idType } : {}),
    content: parsed.text.trim(),
    messageType: item.messageType,
    ...(item.createTime ? { createTime: item.createTime } : {})
  };
};

/** reaction 事件只带 message_id；正文、聊天和上下文统一由机器人 OpenAPI 补齐。 */
export const avatarReactionPort = (
  service: LarkCardService,
  avatarService: LarkAvatarService,
  log: { warn(details: unknown, message?: string): void },
  verifyBotActive?: () => Promise<boolean>
): LarkReactionPort => {
  /**
   * OpenAPI 的 oc_* chat_id 与网页网关的监听白名单不是同一套 id。
   * 这里尽力反查一次，拿不到也不影响正文读取（listChatMessages 仍然使用 oc_*）。
   */
  const resolveChat = async (chatId: string): Promise<ReactionChatInfo | undefined> => {
    if (!chatId.startsWith('oc_')) return undefined;
    try {
      const chat = await avatarService.resolveChat(chatId);
      return {
        ...(chat.webChatId || chat.chatId ? { webChatId: chat.webChatId || chat.chatId } : {}),
        ...(chat.name ? { name: chat.name } : {}),
        ...(chat.type ? { type: chat.type } : {})
      };
    } catch (error) {
      // 替身 Web 登录态失效时无法把 oc_* 映射成网页数字 id；白名单会因此判成 chat_not_listened。
      // 至少把原因留在日志里，排障时能区分“真的不在白名单”和“ID 映射失败”。
      log.warn({ error, chatId }, '飞书表情触发反查群 ID 失败，监听白名单可能无法匹配');
      return undefined;
    }
  };
  return {
  async getMessage(messageId) {
    const message = await service.getMessage(messageId);
    return toReactionMessage(message, message.chatId ? await resolveChat(message.chatId) : undefined, log);
  },
  async listContext(input) {
    const result = await service.listChatMessages({
      chatId: input.chatId,
      // listChatMessages 只接受 omt_* 的 thread id；om_* 会直接 400，导致上下文静默降级。
      ...(input.threadId?.startsWith('omt_') ? { threadId: input.threadId } : {}),
      pageSize: Math.min(50, Math.max(5, input.limit)),
      order: 'desc'
    });
    const chatInfo = await resolveChat(input.chatId);
    const messages = (await Promise.all(result.items.map(item => toReactionMessage(item, chatInfo, log))))
      .filter((item): item is NonNullable<Awaited<ReturnType<typeof toReactionMessage>>> => Boolean(item));
    return messages.reverse().slice(-Math.max(1, input.limit));
  },
  async sendAskCard(input) {
    const summary = escapeCardMarkdown(input.summary);
    if (input.candidates && input.candidates.length > 1) {
      const candidates = input.candidates.slice(0, 5);
      const defaultRoute = input.defaultRoute === 'main' || input.defaultRoute === 'independent'
        ? input.defaultRoute
        : undefined;
      const buttons = defaultRoute
        ? [
            ...candidates.map((bot, index) => ({
              action: 'avatar_reaction_route',
              label: bot.name?.trim() || bot.appId,
              ...(index === 0 ? { style: 'primary' as const } : {}),
              value: { trigger_id: input.triggerId, route: defaultRoute, app_id: bot.appId }
            })),
            { action: 'avatar_reaction_route', label: '取消', value: { trigger_id: input.triggerId, route: 'cancel' } }
          ]
        : [
            ...candidates.slice(0, 3).flatMap((bot, index) => {
              const label = bot.name?.trim() || bot.appId;
              return [
                {
                  action: 'avatar_reaction_route',
                  label: `${label} · 主会话`,
                  ...(index === 0 ? { style: 'primary' as const } : {}),
                  value: { trigger_id: input.triggerId, route: 'main', app_id: bot.appId }
                },
                {
                  action: 'avatar_reaction_route',
                  label: `${label} · 独立会话`,
                  value: { trigger_id: input.triggerId, route: 'independent', app_id: bot.appId }
                }
              ];
            }),
            { action: 'avatar_reaction_route', label: '取消', value: { trigger_id: input.triggerId, route: 'cancel' } }
          ];
      return service.sendChoiceCard({
        chatId: input.chatId,
        replyTo: input.replyTo,
        title: 'AI 替身 · 选择处理机器人',
        sourceBadge: buildLarkOriginSourceBadge(undefined, 'emoji'),
        ...(input.mentionOpenId ? { mentionOpenId: input.mentionOpenId } : {}),
        markdown: [
          `你在一条消息上添加了「${input.emoji}」，当前群内有多个机器人可响应。`,
          '',
          `> ${summary}`,
          '',
          '请选择由哪个机器人处理这一轮：'
        ].join('\n'),
        buttons,
        idempotencyKey: `avatar-reaction-ask:${input.triggerId}`
      });
    }
    return service.sendChoiceCard({
      chatId: input.chatId,
      replyTo: input.replyTo,
      title: 'AI 替身 · 表情触发',
      sourceBadge: buildLarkOriginSourceBadge(undefined, 'emoji'),
      ...(input.mentionOpenId ? { mentionOpenId: input.mentionOpenId } : {}),
      markdown: [
        `你在一条消息上添加了「${input.emoji}」。`,
        '',
        `> ${summary}`,
        '',
        '这一轮交给谁处理？'
      ].join('\n'),
      buttons: [
        { action: 'avatar_reaction_route', label: '发到主会话', style: 'primary', value: { trigger_id: input.triggerId, route: 'main' } },
        { action: 'avatar_reaction_route', label: '单独处理', value: { trigger_id: input.triggerId, route: 'independent' } }
      ],
      idempotencyKey: `avatar-reaction-ask:${input.triggerId}`
    });
  },
  async updateAskCard(input) {
    // 回调返回后稍延再执行 PATCH 兜底，避免与 `card.action.trigger` 同步响应竞争写盘。
    await sleep(800);
    await service.updateChoiceCard({
      messageId: input.messageId,
      text: input.ok ? `✅ ${input.text}` : `⚠️ ${input.text}`,
      sourceBadge: buildLarkOriginSourceBadge(undefined, 'emoji'),
      ...(input.mentionOpenId ? { mentionOpenId: input.mentionOpenId } : {})
    });
  },
  async replyText(input) {
    if (verifyBotActive && !(await verifyBotActive())) {
      log.warn({ messageId: input.messageId }, '飞书机器人配置已移除，跳过表情触发静默回复');
      return undefined;
    }
    return await service.replyText(input);
  }
  };
};

export async function registerLarkRoutes(app: FastifyInstance, options: LarkRoutesOptions = {}) {
  const env = options.env ?? process.env;
  const fetcher = options.fetcher ?? globalThis.fetch;
  let service = options.service;
  const lineage = () => options.assistant?.lifecycle.lineage() ?? [];
  const kittenFor = (sessionId: string) => handoverKittenProfile(lineage(), sessionId);
  const resolveRunningTasks: LarkRunningTasksProvider | undefined = options.resolveRunningTasks
    ?? (options.assistant
      ? createMainSessionRunningTasksProvider({
          listTasks: () => options.assistant!.listTasks(),
          getMainSessionId: () => options.assistant!.mainSessionId,
          getSession: sessionId => typeof options.runtime?.getSession === 'function'
            ? options.runtime.getSession(sessionId)
            : undefined
        })
      : undefined);
  const listeningDisabled = options.listeningDisabled === true;
  const listeningDisabledSource: StartupFlagSource | undefined = listeningDisabled
    ? (options.listeningDisabledSource ?? (env.AGENTDOCK_DISABLE_LARK_LISTENER === 'true' ? 'env' : undefined))
    : undefined;
  const resolvedOutputPlugins = options.outputPlugins ?? options.askUserQuestion?.outputPlugins;
  const resolvedPluginRegistry = resolvedOutputPlugins?.registry ?? defaultOutputPluginRegistry;
  const resolvedPluginAdapters = options.larkPluginAdapters ?? defaultLarkOutputPluginAdapterRegistry;
  const turnTracker = options.turnTracker ?? new LarkTurnTracker();
  const inFlightAuxReactions = new Set<string>();
  const processedAuxReactions = new Map<string, string>();
  const handleAuxiliaryReactionConfirmation = async (
    event: LarkReactionEvent,
    config: StoredLarkConfig,
    overrideService?: LarkCardService
  ): Promise<LarkReactionConfirmationResult | undefined> => {
    if (config.reactionResponseEnabled === false) {
      return {
        handled: false,
        outcome: 'ignored',
        reason: 'disabled',
        messageId: event.messageId
      };
    }
    const preflight = evaluateReactionConfirmationPreflight({
      event,
      config: config.reactionConfirmation
    });
    if (!preflight.ok) {
      return {
        handled: false,
        outcome: 'ignored',
        reason: preflight.reason,
        messageId: event.messageId
      };
    }
    const { intent, emoji, config: reactionConfig } = preflight;
    const locale = getActiveServerLocale();

    // 1. 断点恢复确认卡（TaskRecoveryService）
    if (options.taskRecovery) {
      const recovery = await options.taskRecovery.findByLarkMessageId(event.messageId, config.appId).catch(() => undefined);
      if (recovery) {
        const botService = overrideService ?? await resolveService(undefined, config.appId);
        const allowed = await isLarkOperatorAllowed({
          config,
          ...(event.operatorId ? { operatorOpenId: event.operatorId } : {}),
          operatorType: event.operatorType,
          ...(event.operatorIdentity ? { operatorIdentity: event.operatorIdentity } : {}),
          ...(recovery.larkChatId ? { chatId: recovery.larkChatId } : {}),
          service: botService,
          ...(options.config ? { repository: options.config } : {}),
          log: app.log
        });
        if (!allowed) {
          app.log.warn({ messageId: event.messageId, operatorId: event.operatorId, appId: config.appId, recoveryId: recovery.id }, '飞书表情确认断点恢复卡操作人未授权，已忽略');
          return {
            handled: true,
            outcome: 'ignored',
            reason: 'operator_not_allowed',
            targetKind: 'task_recovery_card',
            intent,
            emoji,
            messageId: event.messageId
          };
        }
        if (recovery.status !== 'pending_confirm') {
          return {
            handled: true,
            outcome: 'ignored',
            reason: 'already_resolved',
            targetKind: 'task_recovery_card',
            intent,
            emoji,
            messageId: event.messageId
          };
        }
        const lockKey = `recovery:${recovery.id}`;
        if (inFlightAuxReactions.has(lockKey)) {
          return {
            handled: true,
            outcome: 'ignored',
            reason: 'duplicate',
            targetKind: 'task_recovery_card',
            intent,
            emoji,
            messageId: event.messageId
          };
        }
        inFlightAuxReactions.add(lockKey);
        try {
          const actorName = await resolveReactionActorName({
            operatorOpenId: event.operatorId,
            allowedUsers: config.allowedUsers,
            service: botService
          });
          const decisionResult = await options.taskRecovery.decide({
            recoveryId: recovery.id,
            decision: intent === 'confirm' ? 'resume' : 'dismiss',
            source: 'lark',
            decidedBy: actorName ?? event.operatorId,
            deferLarkCardSync: false
          });
          if (decisionResult.alreadyDecided) {
            return {
              handled: true,
              outcome: 'ignored',
              reason: 'already_resolved',
              targetKind: 'task_recovery_card',
              intent,
              emoji,
              messageId: event.messageId
            };
          }
          const acked = reactionConfig.ackReply
            ? await sendReactionConfirmationAck({
                service: botService,
                turnTracker,
                appId: config.appId,
                messageId: event.messageId,
                chatType: recovery.larkChatId?.startsWith('oc_') ? 'group' : 'p2p',
                replyInThread: Boolean(recovery.larkChatId?.startsWith('oc_')),
                actorName: actorName ?? event.operatorId,
                intent,
                emoji,
                locale,
                log: app.log
              })
            : false;
          return {
            handled: true,
            outcome: intent === 'confirm' ? 'confirmed' : 'rejected',
            targetKind: 'task_recovery_card',
            intent,
            emoji,
            messageId: event.messageId,
            sessionId: recovery.sessionId,
            ...(decisionResult.dispatchedTaskId ? { taskId: decisionResult.dispatchedTaskId } : {}),
            acked
          };
        } catch (error) {
          app.log.warn({ error, recoveryId: recovery.id, messageId: event.messageId }, '飞书表情处理断点恢复确认失败');
          return {
            handled: true,
            outcome: 'failed',
            reason: 'dispatch_failed',
            targetKind: 'task_recovery_card',
            intent,
            emoji,
            messageId: event.messageId,
            detail: error instanceof Error ? error.message : String(error)
          };
        } finally {
          inFlightAuxReactions.delete(lockKey);
        }
      }
    }

    // 2. AI 飞书替身已发出的会话回复消息（targetScope === 'bot_messages'）
    if (reactionConfig.targetScope === 'bot_messages' && options.larkAvatar && options.runtime) {
      const sentReply = options.larkAvatar.findSentReplyMessage(event.messageId);
      if (sentReply) {
        const botService = overrideService ?? await resolveService(undefined, config.appId);
        const allowed = await isLarkOperatorAllowed({
          config,
          ...(event.operatorId ? { operatorOpenId: event.operatorId } : {}),
          operatorType: event.operatorType,
          ...(event.operatorIdentity ? { operatorIdentity: event.operatorIdentity } : {}),
          chatId: sentReply.chatId,
          service: botService,
          ...(options.config ? { repository: options.config } : {}),
          log: app.log
        });
        if (!allowed) {
          app.log.warn({ messageId: event.messageId, operatorId: event.operatorId, appId: config.appId }, '飞书表情确认替身消息操作人未授权，已忽略');
          return {
            handled: true,
            outcome: 'ignored',
            reason: 'operator_not_allowed',
            targetKind: 'avatar_reply_message',
            intent,
            emoji,
            messageId: event.messageId
          };
        }
        const dedupeKey = `${config.appId}:${event.messageId}`;
        const lockKey = `avatar:${dedupeKey}`;
        if (inFlightAuxReactions.has(lockKey) || processedAuxReactions.has(dedupeKey)) {
          return {
            handled: true,
            outcome: 'ignored',
            reason: 'duplicate',
            targetKind: 'avatar_reply_message',
            intent,
            emoji,
            messageId: event.messageId
          };
        }
        inFlightAuxReactions.add(lockKey);
        try {
          if (options.cardMappings) {
            const persisted = await options.cardMappings.get(larkReactionConfirmChannel(config.appId), event.messageId).catch(() => undefined);
            if (persisted) {
              processedAuxReactions.set(dedupeKey, persisted.createdAt);
              return {
                handled: true,
                outcome: 'ignored',
                reason: 'duplicate',
                targetKind: 'avatar_reply_message',
                intent,
                emoji,
                messageId: event.messageId
              };
            }
          }
          const session = await options.runtime.getSession(sentReply.sessionId).catch(() => undefined);
          if (!session || session.archivedAt || ['failed', 'stopped'].includes(session.state)) {
            return {
              handled: true,
              outcome: 'ignored',
              reason: 'session_unavailable',
              targetKind: 'avatar_reply_message',
              intent,
              emoji,
              messageId: event.messageId
            };
          }
          const actorName = await resolveReactionActorName({
            operatorOpenId: event.operatorId,
            allowedUsers: config.allowedUsers,
            service: botService
          });
          const { prompt, agentPrompt } = buildBotMessageReactionConfirmationPrompts({
            actorName: actorName ?? event.operatorId,
            operatorOpenId: event.operatorId,
            intent,
            emoji,
            messageId: event.messageId,
            chatId: sentReply.chatId,
            locale
          });
          const dispatched = await options.runtime.dispatch(
            sentReply.sessionId,
            prompt,
            'queue',
            agentPrompt,
            undefined,
            'emoji',
            larkReactionConfirmClientMessageId(config.appId, event.messageId)
          );
          const at = new Date().toISOString();
          processedAuxReactions.set(dedupeKey, at);
          if (processedAuxReactions.size > 5_000) {
            const oldest = processedAuxReactions.keys().next().value;
            if (oldest) processedAuxReactions.delete(oldest);
          }
          if (options.cardMappings) {
            const channel = larkReactionConfirmChannel(config.appId);
            await options.cardMappings.save({
              id: `${channel}:${event.messageId}`,
              channel,
              externalId: event.messageId,
              sessionId: sentReply.sessionId,
              extra: JSON.stringify({
                appId: config.appId,
                messageId: event.messageId,
                intent,
                emoji,
                ...(event.operatorId ? { operatorId: event.operatorId } : {}),
                ...(event.actionTime ? { actionTime: event.actionTime } : {}),
                at
              }),
              createdAt: at
            }).catch(error => {
              app.log.warn({ error, messageId: event.messageId, appId: config.appId }, '持久化替身表情确认去重记录失败');
            });
          }
          const acked = reactionConfig.ackReply
            ? await sendReactionConfirmationAck({
                service: botService,
                turnTracker,
                appId: config.appId,
                messageId: event.messageId,
                chatType: sentReply.chatType,
                replyInThread: sentReply.chatType !== 'p2p',
                actorName: actorName ?? event.operatorId,
                intent,
                emoji,
                locale,
                log: app.log
              })
            : false;
          return {
            handled: true,
            outcome: intent === 'confirm' ? 'confirmed' : 'rejected',
            targetKind: 'avatar_reply_message',
            intent,
            emoji,
            messageId: event.messageId,
            sessionId: sentReply.sessionId,
            taskId: dispatched.id,
            acked
          };
        } catch (error) {
          app.log.warn({ error, messageId: event.messageId, sessionId: sentReply.sessionId }, '飞书表情确认替身消息派发失败');
          return {
            handled: true,
            outcome: 'failed',
            reason: 'dispatch_failed',
            targetKind: 'avatar_reply_message',
            intent,
            emoji,
            messageId: event.messageId,
            detail: error instanceof Error ? error.message : String(error)
          };
        } finally {
          inFlightAuxReactions.delete(lockKey);
        }
      }
    }

    return {
      handled: false,
      outcome: 'ignored',
      reason: 'not_target_message',
      intent,
      emoji,
      messageId: event.messageId
    };
  };
  const watchService = options.watchService ?? new LarkWatchService({
    config: options.config,
    llmService: options.llmService,
    resolveLarkService: appId => resolveService(undefined, appId)
  });
  const resolveMainSession = options.assistant && options.runtime
    ? async () => {
        const mainId = options.assistant?.mainSessionId;
        if (!mainId || !options.runtime) return undefined;
        return options.runtime.getSession(mainId).catch(() => undefined);
      }
    : undefined;
  const projectBindings = options.cardMappings && options.runtime
    ? new LarkProjectBindingService(options.cardMappings, {
        listProjects: () => options.runtime!.listProjects(),
        registerProject: (rawPath, meta) => options.runtime!.registerProject(rawPath, meta),
        updateProjectMeta: (cwd, patch) => options.runtime!.updateProjectMeta(cwd, patch),
        removeProject: cwd => options.runtime!.removeProject(cwd)
      })
    : undefined;
  const projectContext: LarkProjectContext | undefined = projectBindings
    ? {
        bindings: projectBindings,
        ...(options.projectSummaries ? { summaries: options.projectSummaries } : {})
      }
    : undefined;
  const legacyAvatarReactionConfig = () => options.larkAvatar?.publicState()?.config;
  const isReactionTriggerMigrationCompleted = async () =>
    Boolean(await readLarkReactionTriggerMigrationState(options.config).catch(() => undefined));
  const buildBotReactionRuntimeContext = async (targetConfig: StoredLarkConfig): Promise<LarkReactionBotRuntimeContext> => {
    const migrationCompleted = await isReactionTriggerMigrationCompleted();
    const resolved = resolveEffectiveBotReactionTriggerConfig(targetConfig, legacyAvatarReactionConfig(), {
      migrationCompleted
    });
    return {
      appId: targetConfig.appId,
      ...(targetConfig.defaultAgentId ? { agentId: targetConfig.defaultAgentId } : {}),
      ...(targetConfig.workspace ? { workspace: targetConfig.workspace } : {}),
      ...(targetConfig.defaultModel ? { model: targetConfig.defaultModel } : {}),
      ...(targetConfig.defaultReasoningEffort ? { reasoningEffort: targetConfig.defaultReasoningEffort } : {}),
      replyEnabled: resolved.config.replyEnabled,
      replyMode: resolved.config.replyMode,
      sessionScope: resolved.config.sessionScope,
      sourceMode: resolved.source === 'legacy_fallback' ? 'legacy' : 'bot'
    };
  };
  const listener = options.listener ?? new LarkLongConnectionListenerPool(app.log, {
    runtime: options.runtime,
    cardMappings: options.cardMappings,
    configRepository: options.config,
    askUserQuestion: options.askUserQuestion,
    outputPlugins: resolvedOutputPlugins,
    larkPluginAdapters: resolvedPluginAdapters,
    turnTracker,
    getLineage: lineage,
    resolveRunningTasks,
    watchService,
    ...(options.assistant ? {
      validateOrchestrator: (sessionId, mode) => options.assistant!.assertCanEnableOrchestrator(sessionId, { orchestratorMode: mode }),
      watchRouting: {
        resolve: input => options.assistant!.resolveWatchCaseRouting(input),
        recordRateLimit: (target, error) => { options.assistant!.recordRoutingRateLimitFailure(target, error); },
        recordSuccess: target => { options.assistant!.recordRoutingSuccess(target); }
      }
    } : {}),
    ...(resolveMainSession ? { resolveMainSession } : {}),
    ...(projectContext ? { projectContext } : {}),
    reactionTriggerContext: {
      getLegacyAvatarConfig: legacyAvatarReactionConfig,
      onConfigsUpdated: async updatedConfigs => {
        if (!listeningDisabled) await syncListeners(updatedConfigs);
        await options.larkAvatar?.refreshReactionSourceStatus();
      }
    },
    env,
    fetcher,
    peerBotAuthorized: (appId, chatId, senderOpenId) => options.agentTools?.isConfiguredPeer(appId, chatId, senderOpenId) ?? Promise.resolve(false),
    onReactionConfirmation: handleAuxiliaryReactionConfirmation,
    onReaction: async (event, config) => {
      if (!options.larkAvatar) return;
      try {
        const allConfigs = await readLarkConfigs(options.config).catch(() => [config]);
        const latestCurrent = allConfigs.find(item => item.appId === config.appId) ?? config;
        const legacyConfig = legacyAvatarReactionConfig();
        const migrationCompleted = await isReactionTriggerMigrationCompleted();
        const currentResolved = resolveEffectiveBotReactionTriggerConfig(latestCurrent, legacyConfig, {
          migrationCompleted
        });
        const currentSettings = toReactionTriggerSettings(currentResolved.config);
        const activeSet = new Set(listener.activeAppIds);
        const activeConfigs = allConfigs.filter(item =>
          (activeSet.size === 0 ? item.listening : activeSet.has(item.appId))
          && item.reactionResponseEnabled !== false
        );
        // 仅将「自身已开启表情触发且触发表情列表命中本次 emojiType」的在线机器人纳入候选仲裁集合，
        // 不同机器人配置不同触发表情时互不阻塞、零仲裁延迟（Issue #159）。
        const eligibleConfigs = activeConfigs.filter(item => {
          const itemResolved = resolveEffectiveBotReactionTriggerConfig(item, legacyConfig, {
            migrationCompleted
          });
          if (!itemResolved.config.enabled) return false;
          const itemSettings = toReactionTriggerSettings(itemResolved.config);
          return Boolean(matchReactionTriggerEmoji(event.emojiType, itemSettings));
        });
        const eligibleBotAppIds = [...new Set(eligibleConfigs.map(item => item.appId))];
        const botPriorityOrder = allConfigs.map(item => item.appId);
        const knownBotIds = new Set<string>();
        for (const item of allConfigs) {
          knownBotIds.add(item.appId);
          const openId = listener.botOpenIdFor?.(item.appId);
          if (openId) knownBotIds.add(openId);
        }
        const botOpenId = listener.botOpenIdFor?.(latestCurrent.appId);
        const avatarService = await resolveService(undefined, latestCurrent.appId);
        const port = avatarReactionPort(
          avatarService,
          options.larkAvatar,
          app.log,
          options.config ? async () => Boolean(await readLarkConfig(options.config, latestCurrent.appId)) : undefined
        );
        await options.larkAvatar.handleReaction(event, port, {
          appId: latestCurrent.appId,
          botName: latestCurrent.name ?? latestCurrent.appId,
          ...(botOpenId ? { botOpenId } : {}),
          eligibleBotAppIds,
          botPriorityOrder,
          knownBotIds,
          botSettings: currentSettings,
          botRuntime: {
            ...(latestCurrent.defaultAgentId ? { agentId: latestCurrent.defaultAgentId } : {}),
            ...(latestCurrent.workspace ? { workspace: latestCurrent.workspace } : {}),
            ...(latestCurrent.defaultModel ? { model: latestCurrent.defaultModel } : {}),
            ...(latestCurrent.defaultReasoningEffort ? { reasoningEffort: latestCurrent.defaultReasoningEffort } : {})
          },
          sourceMode: currentResolved.source === 'legacy_fallback' ? 'legacy' : 'bot',
          // reaction 与消息入口共用同一套机器人白名单；未授权时只落一条 ignored 账本，不派发。
          authorizeOperator: (operatorId, operatorType, operatorIdentity) => isLarkOperatorAllowed({
            config: latestCurrent,
            ...(operatorId ? { operatorOpenId: operatorId } : {}),
            ...(operatorType ? { operatorType } : {}),
            ...(operatorIdentity ? { operatorIdentity } : {}),
            service: avatarService,
            ...(options.config ? { repository: options.config } : {}),
            log: app.log
          })
        });
      } catch (error) {
        app.log.warn({ error, messageId: event.messageId, appId: config.appId }, 'AI 替身处理飞书表情事件失败');
      }
    },
    onCardAction: async (value, operatorOpenId, config, context) => {
      if (options.taskRecovery && isTaskRecoveryCardAction(value)) {
        const botService = await resolveService(undefined, config.appId);
        const allowed = await authorizeCardOperator({
          config,
          ...(operatorOpenId ? { operatorOpenId } : {}),
          service: botService,
          ...(options.config ? { repository: options.config } : {}),
          log: app.log
        });
        if (!allowed) {
          return { type: 'warning', content: '当前账号不在机器人白名单中，无法操作此恢复确认卡' };
        }
        const operatorName = operatorOpenId
          ? config.allowedUsers.find(user => user.openId === operatorOpenId)?.name
          : undefined;
        return options.taskRecovery.handleLarkCardAction({
          value,
          ...(operatorOpenId ? { operatorOpenId } : {}),
          ...(operatorName ? { operatorName } : {}),
          ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {})
        });
      }
      // 飞书内轻量表情触发快捷设置卡片回调（Issue #159）：先判 action 再查库，不影响其他卡片回调
      {
        let rawActionValue: unknown = value;
        if (typeof rawActionValue === 'string') {
          try { rawActionValue = JSON.parse(rawActionValue); } catch { rawActionValue = undefined; }
        }
        const actionName = rawActionValue && typeof rawActionValue === 'object'
          ? (rawActionValue as Record<string, unknown>).action
          : undefined;
        if (isLarkReactionTriggerCardAction(actionName)) {
          const latestBotConfig = (options.config
            ? await readLarkConfig(options.config, config.appId).catch(() => undefined)
            : undefined) ?? config;
          const botService = await resolveService(undefined, latestBotConfig.appId).catch(() => undefined);
          const reactionCardResult = await handleLarkReactionTriggerCardAction({
            value: rawActionValue,
            ...(operatorOpenId ? { operatorOpenId } : {}),
            config: latestBotConfig,
            ...(context?.formValue ? { formValue: context.formValue } : {}),
            ...(context?.openChatId ? { chatId: context.openChatId } : {}),
            repository: options.config,
            legacyAvatarConfig: legacyAvatarReactionConfig(),
            service: botService,
            log: app.log
          });
          if (reactionCardResult) {
            if (reactionCardResult.updatedConfigs) {
              if (!listeningDisabled) await syncListeners(reactionCardResult.updatedConfigs);
              await options.larkAvatar?.refreshReactionSourceStatus();
            }
            return {
              type: reactionCardResult.type,
              content: reactionCardResult.content,
              ...(reactionCardResult.card ? { card: ensureLarkCardUpdateMulti(reactionCardResult.card) } : {})
            };
          }
        }
      }
      if (!options.larkAvatar) return undefined;
      const avatarService = await resolveService(undefined, config.appId);
      const port = avatarReactionPort(
        avatarService,
        options.larkAvatar,
        app.log,
        options.config ? async () => Boolean(await readLarkConfig(options.config, config.appId)) : undefined
      );
      const routed = await options.larkAvatar.resolveReactionRoute({
        value,
        ...(operatorOpenId ? { operatorId: operatorOpenId } : {}),
        appId: config.appId,
        port,
        resolvePort: async targetAppId => {
          const targetConfig = await readLarkConfig(options.config, targetAppId);
          if (!targetConfig) return undefined;
          const targetService = await resolveService(undefined, targetAppId);
          return avatarReactionPort(
            targetService,
            options.larkAvatar!,
            app.log,
            options.config ? async () => Boolean(await readLarkConfig(options.config, targetAppId)) : undefined
          );
        },
        resolveBotContext: async targetAppId => {
          const targetConfig = await readLarkConfig(options.config, targetAppId);
          if (!targetConfig) return undefined;
          return buildBotReactionRuntimeContext(targetConfig);
        },
        authorize: () => authorizeCardOperator({
          config,
          ...(operatorOpenId ? { operatorOpenId } : {}),
          service: avatarService,
          ...(options.config ? { repository: options.config } : {}),
          log: app.log
        })
      });
      if (!routed) return undefined;
      if (routed.type === 'success') {
        const text = routed.content.endsWith('。') ? `✅ ${routed.content}` : `✅ ${routed.content}。`;
        return {
          ...routed,
          card: buildChoiceResolvedCard({
            text,
            sourceBadge: buildLarkOriginSourceBadge(undefined, 'emoji'),
            ...(operatorOpenId ? { mentionOpenId: operatorOpenId } : {})
          })
        };
      }
      return routed;
    }
  });
  const syncListeners = async (configs: Awaited<ReturnType<typeof readLarkConfigs>>) => {
    try { await listener.sync(configs); }
    catch (firstError) {
      app.log.warn({ error: firstError }, '飞书消息监听首次连接失败，正在自动重试');
      try { await listener.sync(configs); }
      catch (error) { app.log.error({ error }, '飞书消息监听连接失败，已保留监听配置'); }
    }
  };
  const storedBot = async (appId?: string) => {
    const stored = await readLarkConfig(options.config, appId);
    return stored ? toLarkBotAuthInput(stored) : undefined;
  };
  const resolveCandidateAuthInput = (
    body: {
      appId?: string;
      authMode?: LarkAuthMode;
      appSecret?: string;
      clearAppSecret?: boolean;
      clientAssertion?: LarkClientAssertionConfigInput | null;
      domain?: string | null;
      oauthBaseUrl?: string | null;
    },
    existing?: StoredLarkConfig
  ): LarkBotConfigInput => {
    const appId = body.appId?.trim() || existing?.appId;
    const authMode = body.authMode ?? resolveLarkAuthMode(existing?.authMode);
    const domain = body.domain === undefined ? existing?.domain : normalizeLarkEndpointUrl(body.domain, 'domain');
    const oauthBaseUrl = body.oauthBaseUrl === undefined ? existing?.oauthBaseUrl : normalizeLarkEndpointUrl(body.oauthBaseUrl, 'oauthBaseUrl');
    if (authMode === 'client_assertion') {
      const clientAssertion = body.clientAssertion !== undefined
        ? normalizeLarkClientAssertionConfig(body.clientAssertion, existing?.clientAssertion)
        : existing?.clientAssertion;
      return {
        appId,
        authMode,
        ...(clientAssertion ? { clientAssertion } : {}),
        ...(domain ? { domain, baseUrl: domain } : {}),
        ...(oauthBaseUrl ? { oauthBaseUrl } : {})
      };
    }
    const appSecret = body.clearAppSecret ? undefined : (body.appSecret?.trim() || existing?.appSecret);
    return {
      appId,
      authMode: 'app_secret',
      appSecret,
      ...(domain ? { domain, baseUrl: domain } : {}),
      ...(oauthBaseUrl ? { oauthBaseUrl } : {})
    };
  };
  const resolveService = async (bot?: LarkBotConfigInput, appId?: string) => {
    if (bot) return createLarkCardService(env, fetcher, bot);
    if (appId) {
      const stored = await storedBot(appId);
      if (!stored) throw new LarkServiceError('LARK_BOT_NOT_FOUND', `Unknown Lark bot: ${appId}`, 404);
      return createLarkCardService(env, fetcher, stored);
    }
    if (service) return service;
    service = createLarkCardService(env, fetcher, await storedBot(appId));
    return service;
  };

  const chatCache = new LarkBotChatCache(20_000);
  const groupToolsMigration = await migrateLarkGroupToolsDefaultOn(options.config);
  if (groupToolsMigration.migrated) {
    app.log.info(
      { migratedAppIds: groupToolsMigration.migratedAppIds },
      '已一次性默认开启存量飞书机器人的 Agent 群协作工具'
    );
  }
  const reactionTriggerMigration = await migrateLarkReactionTriggerConfig(
    options.config,
    legacyAvatarReactionConfig()
  );
  if (reactionTriggerMigration.migrated) {
    app.log.info(
      { migratedAppIds: reactionTriggerMigration.migratedAppIds, migratedNames: reactionTriggerMigration.migratedNames },
      '已一次性将旧版全局表情触发策略迁移至对应飞书机器人维度'
    );
  }
  const initialConfigs = await readLarkConfigs(options.config);
  if (!listeningDisabled) await syncListeners(initialConfigs);
  const reactionSourceStatus = async (): Promise<LarkReactionSourceStatus> => {
    const configs = await readLarkConfigs(options.config);
    const activeAppIds = listener.activeAppIds;
    const activeSet = new Set(activeAppIds);
    const avatarState = options.larkAvatar?.publicState();
    const legacyConfig = avatarState?.config;
    const migrationCompleted = await isReactionTriggerMigrationCompleted();
    const resolvedByAppId = new Map(
      configs.map(config => [
        config.appId,
        resolveEffectiveBotReactionTriggerConfig(config, legacyConfig, { migrationCompleted })
      ])
    );
    const hasAnyTriggerEnabled = configs.some(config => resolvedByAppId.get(config.appId)?.config.enabled === true);
    const shouldInspectCoverage = Boolean(!listeningDisabled && (hasAnyTriggerEnabled || configs.some(config => config.listening)));

    const bots: LarkReactionBotCoverage[] = await Promise.all(configs.map(async config => {
      const resolved = resolvedByAppId.get(config.appId)!;
      const triggerCfg = resolved.config;
      const activeListening = activeSet.has(config.appId);
      const reactionResponseEnabled = config.reactionResponseEnabled !== false;
      const wsState: LarkReactionBotCoverage['wsState'] = listeningDisabled
        ? 'disabled'
        : activeListening
          ? 'online'
          : config.listening
            ? 'connecting'
            : 'offline';
      const botLastEvent = options.larkAvatar?.lastReactionEventForBot?.(config.appId);
      const entry: LarkReactionBotCoverage = {
        appId: config.appId,
        name: config.name ?? config.appId,
        listening: config.listening,
        activeListening,
        reactionResponseEnabled,
        reactionTriggerEnabled: triggerCfg.enabled,
        reactionTriggerEmojis: [...triggerCfg.emojis],
        reactionTriggerRoute: triggerCfg.route,
        reactionReplyEnabled: triggerCfg.replyEnabled,
        reactionTriggerSource: resolved.source,
        wsState,
        ...(botLastEvent ? { lastEvent: botLastEvent } : {}),
        bound: triggerCfg.enabled && config.listening
      };
      if (shouldInspectCoverage && (triggerCfg.enabled || config.listening || activeListening)) {
        try {
          const botService = await resolveService(undefined, config.appId);
          const listed = await chatCache.list(config.appId, botService, { all: true });
          entry.chatCount = listed.items.length;
          entry.chats = listed.items.slice(0, 50).map(item => ({
            chatId: item.chatId,
            ...(item.name ? { name: item.name } : {})
          }));
        } catch (error) {
          entry.chatListError = error instanceof Error ? error.message : String(error);
        }
      }
      const permissionDenied = Boolean(
        (entry.chatListError && /permission|forbidden|403|99991672|99991663|no_permission/i.test(entry.chatListError))
        || botLastEvent?.outcome === 'failed:permission_denied'
      );
      entry.permissionState = permissionDenied
        ? 'permission_denied'
        : (activeListening && reactionResponseEnabled && typeof entry.chatCount === 'number'
            ? 'ready'
            : 'unknown');
      return entry;
    }));

    const triggerEnabledBots = bots.filter(bot => bot.reactionTriggerEnabled === true);
    const boundBotAppIds = triggerEnabledBots.map(bot => bot.appId);

    let bindingState: LarkReactionBindingState;
    if (configs.length === 0) {
      bindingState = 'no_bot';
    } else if (triggerEnabledBots.length > 0) {
      if (triggerEnabledBots.some(bot => bot.activeListening && bot.reactionResponseEnabled)) {
        bindingState = 'bound_ready';
      } else if (triggerEnabledBots.some(bot => bot.activeListening && !bot.reactionResponseEnabled)) {
        bindingState = 'bound_reaction_disabled';
      } else {
        bindingState = 'bound_offline';
      }
    } else {
      const usable = bots.filter(bot => bot.activeListening && bot.reactionResponseEnabled);
      if (usable.length > 1) bindingState = 'auto_multi';
      else if (usable.length === 1) bindingState = 'auto_single';
      else if (bots.some(bot => bot.activeListening && !bot.reactionResponseEnabled)) bindingState = 'bound_reaction_disabled';
      else bindingState = 'bound_offline';
    }

    return {
      botConfigured: configs.length > 0,
      botEnabled: configs.filter(config => config.listening).length,
      botAppIds: configs.map(config => config.appId),
      listenerActive: listener.listening,
      activeAppIds,
      listenerDisabled: listeningDisabled,
      ...(listeningDisabledSource ? { listenerDisabledSource: listeningDisabledSource } : {}),
      boundBotAppIds,
      bindingState,
      bots
    };
  };
  options.larkAvatar?.setReactionSourceStatusProvider(reactionSourceStatus);
  const initialMigrationCompleted = await isReactionTriggerMigrationCompleted();
  const anyInitialReactionEnabled = initialConfigs.some(config =>
    resolveEffectiveBotReactionTriggerConfig(config, legacyAvatarReactionConfig(), {
      migrationCompleted: initialMigrationCompleted
    }).config.enabled
  );
  if (anyInitialReactionEnabled || options.larkAvatar?.publicState()?.config.reactionTriggerEnabled) {
    const source = await reactionSourceStatus();
    options.larkAvatar?.setReactionSourceStatus(source);
    if (source.listenerDisabled || !source.botConfigured) {
      app.log.warn({
        listenerDisabled: source.listenerDisabled,
        botConfigured: source.botConfigured,
        activeAppIds: source.activeAppIds
      }, '已启用飞书表情触发，但飞书机器人 reaction 事件通道未就绪');
    }
  }
  const fallbackCoordinators = new Map<string, LarkMessageCoordinator>();
  options.onHandoverCacheSyncReady?.(change => {
    listener.rebindHandoverSession?.(change);
    for (const coordinator of fallbackCoordinators.values()) {
      coordinator.rebindHandoverSession(change);
    }
  });
  const clearFallbackCoordinator = (appId?: string) => {
    if (!appId) {
      for (const coordinator of fallbackCoordinators.values()) coordinator.stop();
      fallbackCoordinators.clear();
      return;
    }
    const existing = fallbackCoordinators.get(appId);
    if (existing) {
      existing.stop();
      fallbackCoordinators.delete(appId);
    }
  };
  // Web 端或小猫代答（assistant）提交任意交互插件响应后，同步把该会话对应的未锁定飞书插件卡片更新为只读锁定态。
  const unsubscribePluginInteraction = resolvedOutputPlugins?.onInteraction(async event => {
    if (event.source === 'lark' || !options.cardMappings) return;
    const plugin = resolvedPluginRegistry.get(event.pluginId);
    if (!plugin) return;
    const adapter = resolvedPluginAdapters.resolve(plugin);
    if (!adapter?.buildAnsweredCard) return;
    const locale = getActiveServerLocale();
    const channel = event.pluginId === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID
      ? LARK_ASK_CARD_CHANNEL
      : LARK_OUTPUT_PLUGIN_CARD_CHANNEL;
    const mappings = await options.cardMappings.list(channel).catch(() => []);
    for (const mapping of mappings) {
      if (mapping.sessionId !== event.sessionId || !mapping.extra) continue;
      let record: PersistedLarkOutputPluginCard | undefined;
      try { record = JSON.parse(mapping.extra) as PersistedLarkOutputPluginCard; } catch { continue; }
      const recordPluginId = record?.pluginId ? normalizeOutputPluginId(record.pluginId) : BUILTIN_ASK_USER_QUESTION_PLUGIN_ID;
      const recordInstanceId = record?.instanceId || record?.questionId;
      if (!record || recordPluginId !== event.pluginId || recordInstanceId !== event.instanceId || !record.messageId) continue;
      try {
        const botService = await resolveService(undefined, record.appId);
        const payloadObj = event.payload && typeof event.payload === 'object' ? event.payload as Record<string, unknown> : undefined;
        const answerSource = payloadObj?.source === 'lark' || payloadObj?.source === 'web' || payloadObj?.source === 'assistant'
          ? payloadObj.source
          : (event.source === 'assistant' ? 'assistant' : 'web');
        const responderName = typeof payloadObj?.responderName === 'string' && payloadObj.responderName.trim()
          ? payloadObj.responderName.trim()
          : typeof payloadObj?.answeredBy === 'string' && payloadObj.answeredBy.trim()
            ? payloadObj.answeredBy.trim()
            : typeof payloadObj?.decidedBy === 'string' && payloadObj.decidedBy.trim()
              ? payloadObj.decidedBy.trim()
              : typeof payloadObj?.actedBy === 'string' && payloadObj.actedBy.trim()
                ? payloadObj.actedBy.trim()
                : undefined;
        const answerBadge = buildInteractionSourceLarkBadge(answerSource, locale, { responderName });
        const mentionOpenId = normalizeLarkMentionOpenId(record.mentionOpenId);
        const cardInput = {
          plugin,
          payload: event.payload,
          sessionId: event.sessionId,
          webBaseUrl: record.webBaseUrl,
          sourceBadge: answerBadge,
          ...(mentionOpenId ? { mentionOpenId } : {}),
          locale
        };
        const runningTasks = await resolveRunningTasksSafely(resolveRunningTasks, event.sessionId);
        const rawAnsweredCard = withLarkCardMention(adapter.buildAnsweredCard(cardInput), mentionOpenId);
        const answeredCard = runningTasks.length
          ? withLarkCardRunningTasks(rawAnsweredCard, runningTasks, { webBaseUrl: record.webBaseUrl, locale })
          : rawAnsweredCard;
        const patchResult = await updateInteractiveCardWithRetry({
          service: botService,
          messageId: record.messageId,
          sourceBadge: answerBadge,
          ...(mentionOpenId ? { mentionOpenId } : {}),
          card: answeredCard,
          ...(adapter.buildAnsweredFallbackCard
            ? { fallbackCard: () => withLarkCardMention(adapter.buildAnsweredFallbackCard!(cardInput), mentionOpenId) }
            : {}),
          onRetryWarning: details => {
            app.log.warn(
              { ...details, sessionId: event.sessionId, pluginId: event.pluginId, instanceId: event.instanceId, source: event.source },
              '跨端响应同步更新飞书交互插件卡片遇到瞬态错误，准备重试'
            );
          }
        });
        if (!patchResult.ok) {
          app.log.warn(
            {
              error: patchResult.error,
              ...patchResult.telemetry,
              sessionId: event.sessionId,
              pluginId: event.pluginId,
              instanceId: event.instanceId,
              source: event.source,
              messageId: record.messageId
            },
            '网页端/小猫响应后同步更新飞书交互插件卡片失败'
          );
        }
      } catch (error) {
        app.log.warn({ error, sessionId: event.sessionId, pluginId: event.pluginId, instanceId: event.instanceId, source: event.source, messageId: record.messageId }, '网页端/小猫响应后同步更新飞书交互插件卡片失败');
      }
    }
  });

  const sessionBindingLookup = options.config && options.cardMappings
    ? createLarkSessionBindingLookup(
        options.config,
        options.cardMappings,
        sessionId => typeof options.runtime?.getSession === 'function'
          ? options.runtime.getSession(sessionId)
          : Promise.resolve(undefined),
        lineage
      )
    : undefined;
  if (options.taskRecovery && !listeningDisabled && sessionBindingLookup && options.config) {
    const resolveRecoveryMentionOpenId = async (input: {
      sessionId: string;
      interruptedTaskId?: string;
      appId?: string;
      chatId?: string;
      binding?: Awaited<ReturnType<typeof sessionBindingLookup>>;
      service: LarkCardService;
    }): Promise<string | undefined> => {
      const targetAppId = input.binding?.appId ?? input.appId;
      if (options.cardMappings && targetAppId && input.interruptedTaskId) {
        const cardMappings = await options.cardMappings.list(`lark-card:${targetAppId}`).catch(() => []);
        for (const item of cardMappings) {
          if (item.sessionId !== input.sessionId || !item.extra) continue;
          try {
            const parsed = JSON.parse(item.extra) as { runtime_task_id?: string; mention_open_id?: string };
            if (parsed.runtime_task_id === input.interruptedTaskId) {
              const found = normalizeLarkMentionOpenId(parsed.mention_open_id);
              if (found) return found;
            }
          } catch { /* ignore malformed */ }
        }
      }
      const sessionRecord = typeof options.runtime?.getSession === 'function'
        ? await options.runtime.getSession(input.sessionId).catch(() => undefined)
        : undefined;
      return resolveLarkMentionOpenId({
        taskId: input.interruptedTaskId,
        sessionId: input.sessionId,
        sessionSource: sessionRecord?.source,
        sessionSourceId: sessionRecord?.sourceId,
        binding: input.binding,
        appId: targetAppId,
        chatId: input.binding?.chatId ?? input.chatId,
        turnTracker,
        cardMappings: options.cardMappings,
        lineage: lineage(),
        service: input.service
      });
    };
    options.taskRecovery.setLarkPort({
      async sendConfirmCard(record) {
        const binding = await sessionBindingLookup(record.sessionId).catch(() => undefined);
        if (!binding) return undefined;
        const botConfig = await readLarkConfig(options.config!, binding.appId);
        if (!botConfig) return undefined;
        const botService = await resolveService(undefined, binding.appId);
        const mentionOpenId = await resolveRecoveryMentionOpenId({
          sessionId: record.sessionId,
          interruptedTaskId: record.interruptedTaskId,
          binding,
          service: botService
        });
        const cardId = createTaskRecoveryLarkCardId();
        const card = buildTaskRecoveryConfirmCard({
          record,
          cardId,
          ...(mentionOpenId ? { mentionOpenId } : {}),
          ...(botConfig.webBaseUrl ? { webBaseUrl: botConfig.webBaseUrl } : {})
        });
        const recipient = binding.receiveIdType === 'open_id'
          ? { receiveId: binding.chatId, receiveIdType: 'open_id' as const }
          : { chatId: binding.chatId };
        const sent = await botService.sendInteractiveCard({
          ...recipient,
          card,
          ...(mentionOpenId ? { mentionOpenId } : {}),
          idempotencyKey: `trec-${cardId}`.slice(0, 50)
        });
        turnTracker.markOutboundMessage(sent.messageId);
        return {
          appId: binding.appId,
          chatId: sent.chatId ?? binding.chatId,
          messageId: sent.messageId,
          cardId
        };
      },
      async updateCard(record) {
        if (!record.larkAppId || !record.larkMessageId) return;
        const botConfig = await readLarkConfig(options.config!, record.larkAppId);
        const botService = await resolveService(undefined, record.larkAppId);
        const binding = await sessionBindingLookup(record.sessionId).catch(() => undefined);
        const mentionOpenId = await resolveRecoveryMentionOpenId({
          sessionId: record.sessionId,
          interruptedTaskId: record.interruptedTaskId,
          appId: record.larkAppId,
          ...(record.larkChatId ? { chatId: record.larkChatId } : {}),
          binding,
          service: botService
        });
        const locale = getActiveServerLocale();
        const resolvedBadge = buildInteractionSourceLarkBadge(record.decidedSource ?? 'auto', locale);
        const card = ensureLarkCardUpdateMulti(
          withLarkCardMention(
            withLarkCardSourceBadge(
              buildTaskRecoveryResolvedCard({
                record,
                sourceBadge: resolvedBadge,
                ...(mentionOpenId ? { mentionOpenId } : {}),
                locale,
                ...(botConfig?.webBaseUrl ? { webBaseUrl: botConfig.webBaseUrl } : {})
              }),
              resolvedBadge
            ),
            mentionOpenId
          )
        );
        const patchResult = await updateInteractiveCardWithRetry({
          service: botService,
          messageId: record.larkMessageId,
          sourceBadge: resolvedBadge,
          ...(mentionOpenId ? { mentionOpenId } : {}),
          card,
          onRetryWarning: details => {
            app.log.warn({ ...details, recoveryId: record.id }, '更新断点恢复飞书锁定卡片遇到瞬态错误，准备重试');
          }
        });
        if (!patchResult.ok) {
          app.log.warn({ error: patchResult.error, ...patchResult.telemetry, recoveryId: record.id, messageId: record.larkMessageId }, '同步更新断点恢复飞书锁定卡片失败');
        }
      }
    });
  }
  // 绑定飞书群/私聊全轮次实时同步：统一承接全部非飞书入站轮次（系统督办 / Web 对话 / 定时任务 / 可选整理维护）
  // 及其末尾纯 XML 交互插件卡片推送；飞书入站轮次由 LarkMessageCoordinator 独占处理，两边通过共享
  // turnTracker 互斥归属 + 强幂等卡片派发层彻底杜绝重复推卡（不再额外挂载独立的延迟桥接监听）。
  const turnSyncService = !listeningDisabled && options.runtime && typeof options.runtime.onTurnEvent === 'function' && options.config && options.cardMappings
    ? new LarkTurnSyncService({
        runtime: options.runtime,
        configRepository: options.config,
        cardMappings: options.cardMappings,
        turnTracker,
        resolveService: appId => resolveService(undefined, appId),
        log: app.log,
        getLineage: lineage,
        resolveRunningTasks,
        ...(options.assistant ? { assistant: options.assistant } : {}),
        outputPlugins: resolvedOutputPlugins,
        larkPluginAdapters: resolvedPluginAdapters
      })
    : undefined;
  turnSyncService?.start();
  if (turnSyncService && options.onTaskMutatedHandlerReady) {
    options.onTaskMutatedHandlerReady(task => {
      void turnSyncService.handleAssistantTaskMutated(task).catch(error => {
        app.log.warn({ error, taskId: task.id, state: task.state }, '飞书子任务里程碑推送失败');
      });
    });
  }

  app.addHook('onClose', async () => {
    unsubscribePluginInteraction?.();
    await turnSyncService?.close();
    clearFallbackCoordinator();
    inFlightAuxReactions.clear();
    processedAuxReactions.clear();
    listener.stop();
  });
  // 下面这组托管/选人路由统一把 LarkServiceError 翻成对应状态码；全局 errorHandler 只认 RuntimeError，
  // 不包一层的话缺参、已托管、飞书会话不可托管都会变成 500。
  const larkErrors = <Req extends FastifyRequest>(handler: (request: Req) => Promise<unknown>) => async (request: Req, reply: FastifyReply) => {
    try { return await handler(request); }
    catch (error) {
      if (error instanceof LarkServiceError) return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
      throw error;
    }
  };

  // 「托管给机器人」：建一个飞书群（机器人做群主），并把群与某个 AgentDock 会话绑定。
  // 之后该群的消息由 listener 路由到这个会话，实现「用群聊继续这个会话」。
  app.post<{ Params: { id: string }; Body: { appId?: string; name?: string; memberOpenIds?: string[]; syncBotProfile?: boolean; turnSync?: LarkTurnSyncConfigInput } }>('/api/sessions/:id/handover', larkErrors(async request => {
    const sessionId = request.params.id;
    const session = await options.runtime?.getSession(sessionId);
    if (!session) throw new LarkServiceError('SESSION_NOT_FOUND', `Unknown session: ${sessionId}`, 404);
    // 飞书发起的会话已有原群作为入口：再建托管群会让两个群同时驱动同一会话，
    // 且原群的配置变更会 stop 掉它、托管群随之静默换会话。直接拒绝，引导回原群继续。
    if (session.source === 'lark') throw new LarkServiceError('LARK_SESSION_NOT_HANDOVERABLE', '该会话由飞书群发起，请直接在原群继续，无需托管', 409);
    if (!options.cardMappings) throw new LarkServiceError('LARK_HANDOVER_UNAVAILABLE', 'channel mapping storage unavailable', 503);
    const appId = request.body?.appId?.trim();
    if (!appId) throw new LarkServiceError('INVALID_HANDOVER', 'appId is required', 400);
    const channel = larkHandoverChannel(appId);
    // 一个会话只托管到一个群：重复提交（双击、换个机器人再点、或主会话换代已继承托管群）不能再建第二个群。
    const appIds = new Set([appId, ...(await readLarkConfigs(options.config)).map(config => config.appId)]);
    for (const id of appIds) {
      const existing = (await options.cardMappings.list(larkHandoverChannel(id))).find(item => item.sessionId === sessionId);
      if (existing) throw new LarkServiceError('SESSION_ALREADY_HANDED_OVER', '该会话已托管到飞书群，请直接打开已有的托管群', 409);
    }
    const inherited = sessionBindingLookup ? await sessionBindingLookup(sessionId).catch(() => undefined) : undefined;
    if (inherited?.kind === 'handover') {
      throw new LarkServiceError('SESSION_ALREADY_HANDED_OVER', '该会话已托管到飞书群，请直接打开已有的托管群', 409);
    }
    // 主会话托管时用当前小猫的名字（血缘里在岗那只）；普通会话仍走会话标题。
    // 群名兜底也必须清洗：会话标题对附件首发的会话等于一条路径，直接拿来当群名会建出
    // 一个叫 `/Users/xxx/a.png` 的飞书群。用户显式传的 name 不动，那是他的选择。
    const kitten = kittenFor(sessionId);
    const name = request.body?.name?.trim() || handoverGroupName({ kitten, title: session.title, agentId: session.agentId });
    const memberOpenIds = (request.body?.memberOpenIds ?? []).map(id => id.trim()).filter(Boolean);
    if (memberOpenIds.some(id => !id.startsWith('ou_'))) {
      throw new LarkServiceError('INVALID_HANDOVER_MEMBER', '邀请成员必须是 ou_ 开头的 open_id', 400);
    }
    const stored = await readLarkConfig(options.config, appId);
    const botTurnSync = normalizeLarkTurnSyncConfig(stored?.turnSync);
    const groupTurnSync = request.body?.turnSync ? normalizeLarkTurnSyncConfig(request.body.turnSync, botTurnSync) : undefined;
    const effectiveTurnSync = groupTurnSync ?? botTurnSync;
    const bot = await resolveService(undefined, appId);
    const chat = await bot.createChat({ name, memberOpenIds });
    await options.cardMappings.save({
      id: `${channel}:${chat.chatId}`,
      channel,
      externalId: chat.chatId,
      sessionId,
      extra: JSON.stringify({
        appId,
        chatId: chat.chatId,
        sessionId,
        name,
        ...(memberOpenIds.length ? { memberOpenIds } : {}),
        ...(memberOpenIds.length === 1 ? { ownerOpenId: memberOpenIds[0] } : {}),
        ...(groupTurnSync ? { turnSync: groupTurnSync } : {})
      }),
      createdAt: new Date().toISOString()
    });
    // 机器人资料是应用级的：主会话托管时顺手同步成这一代小猫。失败不影响建群，
    // 但要把「需要手动去飞书后台改」的原因带回前端。
    let botProfile: KittenBotSyncResult | null = null;
    if (kitten && request.body?.syncBotProfile !== false) {
      const avatarUrl = larkKittenAvatarPublicUrl({ cdnBaseUrl: env[larkKittenCdnBaseEnv], webBaseUrl: stored?.webBaseUrl });
      botProfile = await syncKittenBotProfile({ lineage: lineage(), sessionId, bot, ...(avatarUrl ? { avatarUrl } : {}) });
    }
    return {
      sessionId,
      appId,
      chatId: chat.chatId,
      name,
      kitten,
      botProfile,
      ...(groupTurnSync ? { turnSync: groupTurnSync } : {}),
      effectiveTurnSync,
      url: `https://applink.feishu.cn/client/chat/open?openChatId=${chat.chatId}`
    };
  }));

  const buildHandoverResponse = async (sessionId: string) => {
    const kitten = kittenFor(sessionId) ?? null;
    if (!options.cardMappings || !options.config || !sessionBindingLookup) {
      return { handover: null, larkBinding: null, kitten };
    }
    const binding = await sessionBindingLookup(sessionId);
    if (!binding) return { handover: null, larkBinding: null, kitten };
    const config = await readLarkConfig(options.config, binding.appId);
    const botTurnSync = normalizeLarkTurnSyncConfig(config?.turnSync);
    const turnSync = binding.turnSync ? normalizeLarkTurnSyncConfig(binding.turnSync, botTurnSync) : undefined;
    const effectiveTurnSync = turnSync ?? botTurnSync;
    const fallbackLabel = binding.kind === 'handover'
      ? '托管群'
      : binding.kind === 'lark-p2p'
        ? '飞书私聊'
        : '飞书群聊';
    const displayName = binding.kind === 'handover'
      ? (binding.name ?? fallbackLabel)
      : (cleanChatName(binding.name) || fallbackLabel);
    const rawThreadId = binding.kind === 'lark-group' && binding.scope?.startsWith('thread:')
      ? binding.scope.slice('thread:'.length).trim()
      : undefined;
    const threadId = rawThreadId?.startsWith('omt_') ? rawThreadId : undefined;
    const url = binding.chatId.startsWith('oc_')
      ? `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(binding.chatId)}${threadId ? `&threadId=${encodeURIComponent(threadId)}` : ''}`
      : undefined;
    const larkBinding = {
      kind: binding.kind,
      appId: binding.appId,
      botName: config?.name ?? binding.appId,
      chatId: binding.chatId,
      chatType: binding.chatType,
      name: displayName,
      ...(url ? { url } : {}),
      ...(turnSync ? { turnSync } : {}),
      effectiveTurnSync
    };
    const handover = binding.kind === 'handover'
      ? {
          appId: binding.appId,
          botName: config?.name ?? binding.appId,
          chatId: binding.chatId,
          name: displayName,
          ...(turnSync ? { turnSync } : {}),
          effectiveTurnSync,
          url: `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(binding.chatId)}`
        }
      : null;
    return {
      handover,
      larkBinding,
      kitten
    };
  };

  const patchSessionTurnSync = async (sessionId: string, body: { turnSync?: LarkTurnSyncConfigInput | null } | undefined) => {
    if (!options.cardMappings || !options.config || !sessionBindingLookup) {
      throw new LarkServiceError('LARK_HANDOVER_UNAVAILABLE', 'channel mapping storage unavailable', 503);
    }
    const binding = await sessionBindingLookup(sessionId);
    if (!binding) {
      throw new LarkServiceError('HANDOVER_NOT_FOUND', '该会话尚未绑定飞书群或私聊', 404);
    }
    const config = await readLarkConfig(options.config, binding.appId);
    const botTurnSync = normalizeLarkTurnSyncConfig(config?.turnSync);
    if (binding.kind === 'handover' && binding.mapping) {
      const targetMapping = binding.mapping.sessionId !== sessionId
        ? rewriteHandoverMappingSession(binding.mapping, sessionId)
        : binding.mapping;
      const extra = parseHandoverMappingExtra(targetMapping.extra);
      if (body?.turnSync === null) {
        delete extra.turnSync;
      } else if (body?.turnSync && typeof body.turnSync === 'object') {
        const current = extra.turnSync ? normalizeLarkTurnSyncConfig(extra.turnSync, botTurnSync) : botTurnSync;
        extra.turnSync = normalizeLarkTurnSyncConfig(body.turnSync, current);
      }
      await options.cardMappings.save({
        ...targetMapping,
        extra: JSON.stringify(extra)
      });
    } else if (body?.turnSync === null) {
      await saveSessionTurnSyncOverride(options.cardMappings, sessionId, null);
    } else if (body?.turnSync && typeof body.turnSync === 'object') {
      const current = binding.turnSync ? normalizeLarkTurnSyncConfig(binding.turnSync, botTurnSync) : botTurnSync;
      await saveSessionTurnSyncOverride(options.cardMappings, sessionId, normalizeLarkTurnSyncConfig(body.turnSync, current));
    }
    return buildHandoverResponse(sessionId);
  };

  // 查这个会话是否已绑定飞书（托管群、原生飞书群聊或飞书私聊），返回绑定信息与生效的全轮次同步策略。
  app.get<{ Params: { id: string } }>('/api/sessions/:id/handover', larkErrors(async request => buildHandoverResponse(request.params.id)));
  app.get<{ Params: { id: string } }>('/api/sessions/:id/lark-binding', larkErrors(async request => buildHandoverResponse(request.params.id)));

  // 更新已绑定飞书会话（托管群 / 普通飞书群聊 / 飞书私聊）的非飞书轮次同步策略；传 null 恢复继承机器人默认策略。
  app.patch<{ Params: { id: string }; Body: { turnSync?: LarkTurnSyncConfigInput | null } }>('/api/sessions/:id/handover', larkErrors(async request => patchSessionTurnSync(request.params.id, request.body)));
  app.patch<{ Params: { id: string }; Body: { turnSync?: LarkTurnSyncConfigInput | null } }>('/api/sessions/:id/lark-binding', larkErrors(async request => patchSessionTurnSync(request.params.id, request.body)));

  // 小猫头像：给前端和飞书一个稳定 URL。飞书拉图时不带 AgentDock cookie，
  // 因此这个路径在 web-access 里单独放行；它只包含一张公开的静态图。
  app.get(larkKittenAvatarPath, async (_request, reply) => {
    try {
      const body = await readKittenAvatar();
      return reply.type('image/png').header('Cache-Control', 'public, max-age=86400').send(body);
    } catch {
      return reply.code(404).send({ error: { code: 'KITTEN_AVATAR_MISSING', message: '小猫头像文件缺失' } });
    }
  });

  // 交接完成（generation + 1）后，把飞书机器人名称/头像同步成当前在岗的小猫。
  // 只接受小猫血缘里的会话；普通会话返回 NOT_MAIN_SESSION，而不是静默改别人的机器人。
  app.post<{ Body: { sessionId?: string } }>('/api/lark/handover/sync-bot', larkErrors(async request => {
    const cats = lineage();
    const sessionId = request.body?.sessionId?.trim() || options.assistant?.mainSessionId;
    if (!sessionId) throw new LarkServiceError('NO_MAIN_SESSION', '还没有主会话，无法同步飞书机器人。', 400);
    const cat = cats.find(item => item.sessionId === sessionId);
    if (!cat) {
      return {
        ok: false, supported: false, updated: false, reason: 'NOT_MAIN_SESSION',
        message: '这个会话不是小猫主会话（没有 assistant_lineage 记录），不会自动修改飞书机器人。请在飞书开放平台后台手动设置机器人名称和头像。'
      } satisfies KittenBotSyncResult;
    }
    const active = cats.find(item => item.familyId === cat.familyId && item.state === 'active');
    if (!active) {
      return {
        ok: false, supported: false, updated: false, reason: 'NO_ACTIVE_CAT',
        message: '这个主会话当前没有在岗的小猫（可能已解除认领），无法判断要同步哪一代。请在飞书开放平台后台手动设置机器人名称和头像。'
      } satisfies KittenBotSyncResult;
    }
    if (!options.config || !options.cardMappings) throw new LarkServiceError('LARK_HANDOVER_UNAVAILABLE', 'channel mapping storage unavailable', 503);
    // 交接后群绑定仍在旧会话上：先找精确绑定，再在同一 family 的旧会话里找。
    const familySessionIds = new Set(cats.filter(item => item.familyId === cat.familyId).map(item => item.sessionId));
    let binding: { appId: string; chatId: string } | undefined;
    for (const config of await readLarkConfigs(options.config)) {
      const mappings = await options.cardMappings.list(larkHandoverChannel(config.appId));
      const exact = mappings.find(item => item.sessionId === sessionId);
      if (exact?.externalId.startsWith('oc_')) { binding = { appId: config.appId, chatId: exact.externalId }; break; }
      const sibling = mappings.find(item => familySessionIds.has(item.sessionId) && item.externalId.startsWith('oc_'));
      if (sibling && !binding) binding = { appId: config.appId, chatId: sibling.externalId };
    }
    if (!binding) throw new LarkServiceError('HANDOVER_NOT_FOUND', '这个主会话还没有托管到飞书群，没有可同步的机器人。', 404);
    const stored = await readLarkConfig(options.config, binding.appId);
    const bot = await resolveService(undefined, binding.appId);
    const avatarUrl = larkKittenAvatarPublicUrl({ cdnBaseUrl: env[larkKittenCdnBaseEnv], webBaseUrl: stored?.webBaseUrl });
    const result = await syncKittenBotProfile({ lineage: cats, sessionId, bot, ...(avatarUrl ? { avatarUrl } : {}) });
    return { ...result, appId: binding.appId, chatId: binding.chatId };
  }));

  // 批量取用户头像+姓名，给「托管」弹窗的成员胶囊做头像展示。
  app.get<{ Querystring: { appId?: string; openIds?: string } }>('/api/lark/user-profiles', larkErrors(async request => {
    const appId = request.query.appId?.trim();
    if (!appId) throw new LarkServiceError('INVALID_PROFILES_QUERY', 'appId is required', 400);
    const ids = [...new Set((request.query.openIds ?? '').split(',').map(value => value.trim()).filter(value => value.startsWith('ou_')))].slice(0, 20);
    const bot = await resolveService(undefined, appId);
    const users = await Promise.all(ids.map(async openId => {
      const profile = await bot.getUserProfile(openId).catch((): { name: string; avatarUrl?: string } => ({ name: openId }));
      return { openId, name: profile.name, ...(profile.avatarUrl ? { avatarUrl: profile.avatarUrl } : {}) };
    }));
    return { users };
  }));

  // 机器人创建者（自建应用 owner）：托管默认邀请「机器人 + 创建者自己」用。
  app.get<{ Querystring: { appId?: string } }>('/api/lark/app-owner', larkErrors(async request => {
    const appId = request.query.appId?.trim();
    if (!appId) throw new LarkServiceError('INVALID_APP_OWNER_QUERY', 'appId is required', 400);
    const bot = await resolveService(undefined, appId);
    const owner = await bot.getAppOwner();
    if (!owner.openId) return { owner: null };
    const profile = await bot.getUserProfile(owner.openId).catch((): { name: string; avatarUrl?: string } => ({ name: owner.openId! }));
    return { owner: { openId: owner.openId, name: profile.name, ownerType: owner.ownerType, ...(profile.avatarUrl ? { avatarUrl: profile.avatarUrl } : {}) } };
  }));

  // 按姓名/ID 搜人（机器人可见范围）：
  // - 默认精确模式兼容历史「托管」弹窗按姓名反查；
  // - mode=contains 时返回可见群成员列表及所属群名，支持白名单下拉直选与重名消歧。
  app.get<{ Querystring: { appId?: string; q?: string; memberType?: string; mode?: string } }>('/api/lark/member-search', larkErrors(async request => {
    const appId = request.query.appId?.trim();
    const query = request.query.q?.trim() ?? '';
    const memberType = request.query.memberType === 'bot' ? 'bot' : 'user';
    const mode = request.query.mode === 'contains' ? 'contains' : 'exact';
    if (!appId) throw new LarkServiceError('INVALID_MEMBER_SEARCH', 'appId is required', 400);
    const bot = await resolveService(undefined, appId);
    if (mode === 'contains') {
      try {
        const result = await bot.searchVisibleChatMembers({ query, memberTypes: [memberType], limit: 50 });
        return {
          users: result.users.map(user => ({ openId: user.openId, name: user.name, chatNames: user.chatNames })),
          scannedChats: result.scannedChats,
          scannedMembers: result.scannedMembers,
          truncatedChats: result.truncatedChats
        };
      } catch (error) {
        if (error instanceof LarkServiceError && ['LARK_NAME_RESOLUTION_LIMIT'].includes(error.code)) {
          return { users: [], error: error.message, errorCode: error.code };
        }
        if (isLarkOpenApiPermissionError(error)) {
          const authUrl = /^cli_[\w-]+$/.test(appId) ? `https://open.larkoffice.com/app/${encodeURIComponent(appId)}/auth` : undefined;
          return {
            users: [],
            error: error instanceof Error ? error.message : String(error),
            errorCode: error instanceof LarkServiceError ? error.code : 'LARK_PERMISSION_REQUIRED',
            isPermissionError: true,
            ...(authUrl ? { permissionUrl: authUrl } : {})
          };
        }
        throw error;
      }
    }
    if (!query) return { users: [] };
    try {
      const users = await bot.resolveChatUsersByNames([query], [memberType]);
      return { users: users.map(user => ({ openId: user.openId, name: user.name })) };
    } catch (error) {
      if (error instanceof LarkServiceError && ['LARK_USER_NAME_NOT_FOUND', 'LARK_USER_NAME_AMBIGUOUS', 'LARK_NAME_RESOLUTION_LIMIT', 'INVALID_LARK_ALLOWLIST_ENTRY'].includes(error.code)) {
        return { users: [], error: error.message };
      }
      throw error;
    }
  }));

  // 白名单保存前预检（Issue #190）：逐条回报「已匹配 / open_id 直填 / 未找到 / 重名需选择 / 格式无效」，
  // 并明确区分「缺 OpenAPI 权限」与「群成员已成功拉取但未命中」。
  app.post<{ Body: { appId?: string; entries?: unknown; memberType?: string } }>('/api/lark/allowlist/validate', larkErrors(async request => {
    const appId = request.body?.appId?.trim();
    if (!appId) throw new LarkServiceError('INVALID_ALLOWLIST_VALIDATE', 'appId is required', 400);
    const rawEntries = request.body?.entries;
    if (!Array.isArray(rawEntries) || rawEntries.some(item => typeof item !== 'string')) {
      throw new LarkServiceError('INVALID_ALLOWLIST_VALIDATE', 'entries must be an array of strings', 400);
    }
    const memberType = request.body?.memberType === 'bot' ? 'bot' : 'user';
    const bot = await resolveService(undefined, appId);
    try {
      const result = await bot.resolveChatUsersByNamesDetailed(rawEntries, [memberType]);
      return {
        ok: true as const,
        scannedChats: result.scannedChats,
        scannedMembers: result.scannedMembers,
        truncatedChats: result.truncatedChats,
        entries: result.entries
      };
    } catch (error) {
      if (error instanceof LarkServiceError) {
        const isPermissionError = isLarkOpenApiPermissionError(error);
        const permissionUrl = isPermissionError && /^cli_[\w-]+$/.test(appId)
          ? `https://open.larkoffice.com/app/${encodeURIComponent(appId)}/auth`
          : undefined;
        return {
          ok: false as const,
          errorCode: error.code,
          error: error.message,
          isPermissionError,
          ...(permissionUrl ? { permissionUrl } : {})
        };
      }
      throw error;
    }
  }));

  // 「托管」弹窗的选人来源：列出某个飞书群里机器人可见的成员（带姓名 + open_id），
  // 用户按名字勾选即可，不需要自己去翻自己的 open_id。
  app.get<{ Querystring: { appId?: string; chatId?: string } }>('/api/lark/chat-members', larkErrors(async request => {
    const appId = request.query.appId?.trim();
    const chatId = request.query.chatId?.trim();
    if (!appId) throw new LarkServiceError('INVALID_MEMBERS_QUERY', 'appId is required', 400);
    if (!chatId?.startsWith('oc_')) throw new LarkServiceError('INVALID_MEMBERS_QUERY', 'chatId must start with oc_', 400);
    const bot = await resolveService(undefined, appId);
    const result = await bot.listChatMembers({ chatId, memberTypes: ['user'], pageSize: 100 });
    const users = result.items.filter(item => item.memberType === 'user' && item.openId).map(item => ({ openId: item.openId!, name: item.name }));
    return { users };
  }));

  await registerLarkAgentToolRoutes(app, options.agentTools);

  const buildPublicLarkConfigs = async (
    configs: StoredLarkConfig[],
    extras: { includeGroupToolsNotice?: boolean } = {}
  ) => publicLarkConfigs(configs, {
    activeAppIds: listener.activeAppIds,
    listeningDisabled,
    ...(listeningDisabledSource ? { listeningDisabledSource } : {}),
    ...(extras.includeGroupToolsNotice ? { groupToolsMigrationNotice: await readLarkGroupToolsMigrationNotice(options.config) } : {}),
    legacyAvatarReactionConfig: legacyAvatarReactionConfig(),
    reactionTriggerMigrationCompleted: await isReactionTriggerMigrationCompleted()
  });

  app.get('/api/lark/status', async () => ({
    ...larkConfigurationStatus(env, await storedBot()),
    configuredBots: (await readLarkConfigs(options.config)).length,
    listening: listener.listening,
    activeAppIds: listener.activeAppIds,
    listeningDisabled,
    ...(listeningDisabledSource ? { listeningDisabledSource } : {})
  }));
  app.get('/api/lark/config', async () => buildPublicLarkConfigs(await readLarkConfigs(options.config), { includeGroupToolsNotice: true }));

  /** 机器人维度表情触发配置保存入口（Issue #159）：只更新指定机器人，不影响其他机器人。 */
  app.put<{ Params: { appId: string }; Body: LarkBotReactionTriggerConfigInput }>('/api/lark/bots/:appId/reaction-trigger', larkErrors(async request => {
    const appId = request.params.appId?.trim();
    if (!appId) throw new LarkServiceError('INVALID_LARK_CONFIG', 'appId is required', 400);
    const migrationCompleted = await isReactionTriggerMigrationCompleted();
    const updated = await updateBotReactionTrigger(options.config, appId, request.body ?? {}, {
      legacyAvatarConfig: legacyAvatarReactionConfig(),
      migrationCompleted
    });
    await recordReactionTriggerAudit(options.config, {
      appId,
      botName: updated.bot.name ?? appId,
      adminRole: 'web',
      channel: 'web_api',
      action: 'web_update',
      outcome: 'applied',
      before: reactionTriggerAuditSummary(updated.before),
      after: reactionTriggerAuditSummary(updated.after)
    });
    if (!listeningDisabled) await syncListeners(updated.configs);
    await options.larkAvatar?.refreshReactionSourceStatus();
    const collection = await buildPublicLarkConfigs(updated.configs);
    const bot = collection.bots.find(item => item.appId === appId);
    return { ok: true, bot, config: collection };
  }));

  /** 批量动作：将当前机器人（或显式配置）的表情触发设置复制应用到全部或指定机器人（Issue #159）。 */
  app.post<{ Body: { sourceAppId?: string; reactionTrigger?: LarkBotReactionTriggerConfigInput; targetAppIds?: string[] } }>('/api/lark/reaction-trigger/apply-all', larkErrors(async request => {
    const body = request.body ?? {};
    const migrationCompleted = await isReactionTriggerMigrationCompleted();
    const applied = await applyReactionTriggerToBots(options.config, {
      ...(body.sourceAppId?.trim() ? { sourceAppId: body.sourceAppId.trim() } : {}),
      ...(body.reactionTrigger !== undefined ? { reactionTrigger: body.reactionTrigger } : {}),
      ...(Array.isArray(body.targetAppIds) ? { targetAppIds: body.targetAppIds } : {}),
      legacyAvatarConfig: legacyAvatarReactionConfig(),
      migrationCompleted
    });
    await recordReactionTriggerAudit(options.config, {
      appId: body.sourceAppId?.trim() || applied.updatedAppIds[0] || 'all',
      adminRole: 'web',
      channel: 'web_api',
      action: 'web_apply_all',
      outcome: 'applied',
      detail: `updated=${applied.updatedAppIds.join(',')}`,
      after: reactionTriggerAuditSummary(applied.appliedConfig)
    });
    if (!listeningDisabled) await syncListeners(applied.configs);
    await options.larkAvatar?.refreshReactionSourceStatus();
    const collection = await buildPublicLarkConfigs(applied.configs);
    return { ok: true, updatedAppIds: applied.updatedAppIds, appliedConfig: applied.appliedConfig, config: collection };
  }));

  /** 独立监听链路面板一键恢复监听/开启表情回应/刷新群覆盖（Issue #159）。 */
  app.post<{ Params: { appId: string }; Body: { enableListening?: boolean; enableReactionResponse?: boolean; listening?: boolean } }>('/api/lark/bots/:appId/listener/recover', larkErrors(async request => {
    const appId = request.params.appId?.trim();
    if (!appId) throw new LarkServiceError('INVALID_LARK_CONFIG', 'appId is required', 400);
    if (listeningDisabled) {
      throw new LarkServiceError('LARK_LISTENING_DISABLED', formatLarkListeningDisabledError('bot_recover', listeningDisabledSource), 409);
    }
    const existing = await readLarkConfig(options.config, appId);
    if (!existing) throw new LarkServiceError('LARK_BOT_NOT_FOUND', `Unknown Lark bot: ${appId}`, 404);
    const body = request.body ?? {};
    const desiredListening = typeof body.listening === 'boolean'
      ? body.listening
      : body.enableListening !== false;
    const enableReactionResponse = body.enableReactionResponse === true;
    const needsSave = existing.listening !== desiredListening
      || (enableReactionResponse && existing.reactionResponseEnabled === false);
    const configs = needsSave
      ? await saveLarkConfig(options.config, options.agents, {
          originalAppId: existing.appId,
          listening: desiredListening,
          ...(enableReactionResponse ? { reactionResponseEnabled: true } : {})
        })
      : await readLarkConfigs(options.config);
    chatCache.invalidate(appId);
    await syncListeners(configs);
    const source = await reactionSourceStatus();
    options.larkAvatar?.setReactionSourceStatus(source);
    const collection = await buildPublicLarkConfigs(configs);
    return { ok: true, appId, config: collection, source };
  }));

  /** 读取表情触发配置变更审计记录（用于排障与审计核验）。 */
  app.get<{ Querystring: { limit?: string } }>('/api/lark/reaction-trigger/audit', async request => {
    const requested = Number(request.query.limit);
    const limit = Number.isFinite(requested) ? Math.min(100, Math.max(1, Math.floor(requested))) : 30;
    return { entries: await readReactionTriggerAuditLog(options.config, limit) };
  });
  app.post<{ Body: { id?: string } }>('/api/lark/config/group-tools-migration-notice/ack', async (request, reply) => {
    const id = request.body?.id?.trim();
    if (!id) return reply.code(400).send({ error: { code: 'INVALID_NOTICE_ID', message: 'id is required' } });
    const ok = await ackLarkGroupToolsMigrationNotice(options.config, id);
    return { ok };
  });
  app.post<{
    Body: {
      originalAppId?: string;
      appId?: string;
      authMode?: LarkAuthMode;
      appSecret?: string;
      clientAssertion?: LarkClientAssertionConfigInput | null;
      domain?: string | null;
      oauthBaseUrl?: string | null;
    };
  }>('/api/lark/bot/inspect', async (request, reply) => {
    try {
      const body = request.body ?? {};
      const existing = body.originalAppId?.trim()
        ? await readLarkConfig(options.config, body.originalAppId.trim())
        : undefined;
      const bot = createLarkCardService(env, fetcher, resolveCandidateAuthInput(body, existing));
      return await bot.getBotInfo();
    } catch (error) {
      if (error instanceof LarkServiceError) return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
      throw error;
    }
  });
  app.post<{
    Body: {
      appId?: string;
    };
  }>('/api/lark/bot/sync', async (request, reply) => {
    try {
      const requestedAppId = request.body?.appId?.trim();
      if (requestedAppId) {
        const existing = await readLarkConfig(options.config, requestedAppId);
        if (!existing) throw new LarkServiceError('LARK_BOT_NOT_FOUND', `Unknown Lark bot: ${requestedAppId}`, 404);
        const bot = createLarkCardService(env, fetcher, toLarkBotAuthInput(existing));
        const info = await bot.getBotInfo();
        const saved = await saveLarkConfig(options.config, options.agents, {
          originalAppId: existing.appId,
          name: info.appName,
          avatarUrl: info.avatarUrl ?? ''
        });
        if (!options.service) service = undefined;
        return {
          botInfo: info,
          config: publicLarkConfigs(saved, { activeAppIds: listener.activeAppIds, listeningDisabled, ...(listeningDisabledSource ? { listeningDisabledSource } : {}) })
        };
      }
      const configs = await readLarkConfigs(options.config);
      const synced: Array<{ appId: string; botInfo: Awaited<ReturnType<LarkCardService['getBotInfo']>> }> = [];
      const failed: Array<{ appId: string; code?: string; message: string }> = [];
      for (const existing of configs) {
        try {
          const bot = createLarkCardService(env, fetcher, toLarkBotAuthInput(existing));
          const info = await bot.getBotInfo();
          await saveLarkConfig(options.config, options.agents, {
            originalAppId: existing.appId,
            name: info.appName,
            avatarUrl: info.avatarUrl ?? ''
          });
          synced.push({ appId: existing.appId, botInfo: info });
        } catch (error) {
          failed.push({
            appId: existing.appId,
            ...(error instanceof LarkServiceError ? { code: error.code } : {}),
            message: error instanceof Error ? error.message : String(error)
          });
        }
      }
      if (!options.service && synced.length) service = undefined;
      const latest = await readLarkConfigs(options.config);
      return {
        synced,
        failed,
        config: publicLarkConfigs(latest, { activeAppIds: listener.activeAppIds, listeningDisabled, ...(listeningDisabledSource ? { listeningDisabledSource } : {}) })
      };
    } catch (error) {
      if (error instanceof LarkServiceError) return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
      throw error;
    }
  });

  // 一个本地服务进程只保留一个扫码流程，避免多标签页重复创建。
  let registration: AbortController | undefined;
  app.addHook('preClose', async () => registration?.abort());
  app.post('/api/lark/bot/oneclick', async (request, reply) => {
    if (!options.config) return reply.code(503).send({ error: { message: '当前服务未配置持久化存储，无法保存机器人。' } });
    if (registration) return reply.code(409).send({ error: { message: '已有扫码创建流程进行中，请先完成或取消。' } });
    const controller = new AbortController();
    registration = controller;
    const stream = openSseStream({
      request,
      reply,
      streams: options.streams,
      // IncomingMessage.close 也会在请求体读完时触发；响应关闭才代表客户端离开。
      closeOnRequestClose: false,
      initialPayload: false,
      heartbeatMs: 15_000,
      heartbeatPayload: 'event: heartbeat\ndata: {}\n\n'
    });
    const send = (event: string, data: unknown) => {
      stream.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const offClose = stream.onClose(() => controller.abort());
    if (stream.isClosed()) {
      offClose();
      controller.abort();
      if (registration === controller) registration = undefined;
      return;
    }
    const deadline = setTimeout(() => controller.abort(new Error('REGISTRATION_TIMEOUT')), options.registrationTimeoutMs ?? 12 * 60_000);
    send('connected', { message: '正在生成二维码' });
    try {
      const result = await abortable((options.registerApp ?? larkRegisterApp)({
        ...LARK_ONECLICK_PRESET,
        createOnly: true,
        signal: controller.signal,
        onQRCodeReady: ({ url, expireIn }) => send('qrcode', { url, expireIn }),
        onStatusChange: ({ status }) => send('status', { status })
      }), controller.signal);
      clearTimeout(deadline);
      controller.signal.throwIfAborted();
      const appId = result.client_id;
      const appSecret = result.client_secret;
      if (!appId || !appSecret) throw new Error('INVALID_CREDENTIALS');
      if (await readLarkConfig(options.config, appId)) throw new Error('BOT_ALREADY_EXISTS');
      send('status', { status: 'saving' });
      // 凭证一旦收到就先持久化；名称查询失败、页面断开均不能丢失已创建的应用。
      let saved = await saveLarkConfig(options.config, options.agents, {
        stage: 'lark',
        appId,
        appSecret,
        name: appId,
        listening: !listeningDisabled,
        groupToolsEnabled: defaultLarkGroupToolsEnabled,
        groupToolsAllowSend: defaultLarkGroupToolsAllowSend
      });
      let appName = appId;
      let warning: string | undefined;
      try {
        const bot = createLarkCardService(env, fetcher, { appId, appSecret });
        const info = await abortable(bot.getBotInfo(), AbortSignal.timeout(3000));
        appName = info.appName;
        // 头像是这个接口的顺带产物，之前被丢掉了；undefined 时 saveLarkConfig 会保留已存的值。
        saved = await saveLarkConfig(options.config, options.agents, { stage: 'lark', originalAppId: appId, name: appName, avatarUrl: info.avatarUrl });
      } catch {
        warning = '机器人凭证已保存，名称暂时无法读取。可稍后在设置中继续配置。';
      }
      if (!listeningDisabled) await syncListeners(saved);
      send('success', { appId, appName, warning, config: publicLarkConfigs(saved, { activeAppIds: listener.activeAppIds, listeningDisabled, ...(listeningDisabledSource ? { listeningDisabledSource } : {}) }) });
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      const expired = code === 'expired_token' || (controller.signal.reason as Error)?.message === 'REGISTRATION_TIMEOUT';
      if (!controller.signal.aborted || expired) send('error', {
        code: expired ? 'expired' : 'failed',
        message: expired ? '二维码已过期，请重新生成。' : code === 'access_denied' ? '已取消授权，可重新生成二维码。' : '创建未完成，请先刷新机器人列表确认是否已保存，再重试；也可使用手动配置。'
      });
    } finally {
      clearTimeout(deadline);
      offClose();
      controller.abort();
      if (registration === controller) registration = undefined;
      stream.end();
    }
  });
  app.get<{ Params: { appId: string }; Querystring: { pageToken?: string; all?: string; refresh?: string } }>('/api/lark/bots/:appId/chats', async (request, reply) => {
    try {
      const botService = await resolveService(undefined, request.params.appId);
      const all = request.query.all === '1' || request.query.all === 'true';
      const refresh = request.query.refresh === '1' || request.query.refresh === 'true';
      return await chatCache.list(request.params.appId, botService, {
        ...(request.query.pageToken ? { pageToken: request.query.pageToken } : {}),
        all,
        refresh
      });
    } catch (error) {
      if (error instanceof LarkServiceError) return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message, ...(error.details?.consoleUrl ? { consoleUrl: error.details.consoleUrl } : {}) } });
      throw error;
    }
  });
  registerLarkWatchRoutes(app, {
    watchService,
    llmService: options.llmService,
    ...(options.runtime?.listAgents ? { listAgents: () => options.runtime!.listAgents!(true) } : {}),
    resolveBotDefaultAgentId: async botId => {
      const bots = await readLarkConfigs(options.config).catch(() => []);
      return bots.find(bot => bot.appId === botId)?.defaultAgentId;
    }
  });
  registerLarkRegexTriggerRoutes(app, {
    config: options.config,
    chatCache,
    resolveService: appId => resolveService(undefined, appId),
    dispatchBackfillTurn: async input => {
      if (!options.runtime) {
        throw new LarkServiceError('LARK_RUNTIME_UNAVAILABLE', 'Agent runtime 不可用，无法发起轮次', 503);
      }
      const { botConfig, rule, message, matchedText, triggerType } = input;
      let coordinator = listener.coordinatorFor?.(botConfig.appId);
      if (!coordinator) {
        coordinator = fallbackCoordinators.get(botConfig.appId);
        if (!coordinator) {
          const botService = await resolveService(undefined, botConfig.appId);
          coordinator = new LarkMessageCoordinator(
            options.runtime,
            botService,
            app.log,
            Math.random,
            undefined,
            (chatId, senderOpenId) => options.agentTools?.isConfiguredPeer(botConfig.appId, chatId, senderOpenId) ?? Promise.resolve(false),
            options.cardMappings,
            options.config,
            options.askUserQuestion,
            resolvedOutputPlugins,
            resolvedPluginAdapters,
            turnTracker,
            DEFAULT_POST_CALLBACK_CARD_PATCH_DELAY_MS,
            lineage,
            resolveRunningTasks,
            options.assistant
              ? (sessionId, mode) => options.assistant!.assertCanEnableOrchestrator(sessionId, { orchestratorMode: mode })
              : undefined,
            watchService,
            resolveMainSession,
            undefined,
            projectContext
          );
          fallbackCoordinators.set(botConfig.appId, coordinator);
        }
      }
      const event: LarkMessageEvent = {
        messageId: message.messageId,
        chatId: rule.chatId,
        chatType: 'group',
        ...(message.createTime ? { createTime: message.createTime } : message.createdAt ? { createTime: message.createdAt } : {}),
        ...(message.rootId ? { rootId: message.rootId } : {}),
        ...(message.parentId ? { parentId: message.parentId } : {}),
        ...(message.threadId ? { threadId: message.threadId } : {}),
        messageType: message.msgType || 'text',
        content: JSON.stringify({ text: message.text }),
        ...(message.senderId ? { senderOpenId: message.senderId } : {}),
        ...(message.senderType ? { senderType: message.senderType } : {}),
        mentions: []
      };
      const result = await coordinator.triggerRegexMatch({
        event,
        config: botConfig,
        rule,
        matchedText,
        messageText: message.text,
        ...(message.senderName ? { senderName: message.senderName } : {}),
        triggerType
      });
      return {
        ...(result.sessionId ? { sessionId: result.sessionId } : {}),
        ...(result.cardMessageId ? { cardMessageId: result.cardMessageId } : {})
      };
    }
  });
  app.get<{ Params: { appId: string; chatId: string }; Querystring: { pageToken?: string } }>('/api/lark/bots/:appId/chats/:chatId/members', async (request, reply) => {
    try {
      return await (await resolveService(undefined, request.params.appId)).listChatMembers({
        chatId: request.params.chatId,
        memberTypes: ['user'],
        pageSize: 100,
        ...(request.query.pageToken ? { pageToken: request.query.pageToken } : {})
      });
    } catch (error) {
      if (error instanceof LarkServiceError) return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
      throw error;
    }
  });
  app.get<{ Querystring: { appId?: string } }>('/api/lark/hooks/status', async (request, reply) => {
    const config = await readLarkConfig(options.config, request.query.appId);
    if (!config) return reply.code(404).send({ error: { code: 'LARK_BOT_NOT_FOUND', message: 'Unknown Lark bot' } });
    return larkHookStatus(config.defaultAgentId, config.workspace);
  });
  app.post<{
    Body: {
      appId?: string;
      event?: Record<string, unknown>;
      messageId?: string;
      emojiType?: string;
      operatorId?: string;
      operatorType?: string;
      actionTime?: string;
    };
  }>('/api/lark/reaction-confirm-test', async (request, reply) => {
    if (!options.allowReactionTest) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'reaction-confirm-test 只在隔离沙箱开启' } });
    }
    const body = request.body ?? {};
    const rawEvent = body.event ?? {
      message_id: body.messageId,
      reaction_type: { emoji_type: body.emojiType },
      operator_type: body.operatorType ?? 'user',
      user_id: { open_id: body.operatorId ?? 'ou_sandbox_user' },
      ...(body.actionTime ? { action_time: body.actionTime } : {})
    };
    const reaction = parseLarkReactionEvent(rawEvent);
    if (!reaction) {
      return reply.code(400).send({ error: { code: 'INVALID_INPUT', message: '需要合法的 message_id 与 emoji_type' } });
    }
    const storedConfig = await readLarkConfig(options.config, body.appId?.trim() || undefined);
    const botConfig: StoredLarkConfig = storedConfig ?? {
      appId: body.appId?.trim() || 'cli_sandbox_bot',
      appSecret: 'sandbox_secret',
      preInjectPrompt: '',
      listening: false,
      groupToolsEnabled: false,
      groupToolsAllowSend: false,
      groupSessionScope: 'chat',
      pushIntervalMs: 1_000,
      hideTraceOnComplete: true,
      quietReply: false,
      mentionOnProgressCard: false,
      allowedUsers: [],
      allowedEmails: [],
      allowedBots: [],
      peerBotsAllowed: true,
      highRiskAllowedUsers: [],
      highRiskAllowedEmails: [],
      highRiskPattern: defaultHighRiskPattern,
      gateEnabled: false,
      softGateEnabled: false,
      hardGateEnabled: false,
      hookTrustConfirmed: false
    };
    const ackReplies: Array<{ messageId: string; text: string; replyInThread?: boolean }> = [];
    const updatedCards: Array<{ messageId: string; card: Record<string, unknown> }> = [];
    const sandboxService = {
      async getUserName(openId: string) { return openId === 'ou_sandbox_user' ? '沙箱用户' : openId; },
      async getUserEmails() { return []; },
      async resolveChatUsersByNames() { return []; },
      async updateInteractiveCard(input: { messageId: string; card: Record<string, unknown> }) {
        updatedCards.push({ messageId: input.messageId, card: input.card });
      },
      async replyText(input: { messageId: string; text: string; replyInThread?: boolean }) {
        ackReplies.push(input);
        return { messageId: `om_sandbox_ack_${ackReplies.length}` };
      },
      async send() { return { messageId: 'om_sandbox_card_1' }; },
      async reply() { return { messageId: 'om_sandbox_card_1' }; },
      async update() {},
      async sendText() { return { messageId: 'om_sandbox_text_1' }; }
    } as unknown as LarkCardService;
    const coordinator = listener.coordinatorFor?.(botConfig.appId) ?? (options.runtime
      ? new LarkMessageCoordinator(
          options.runtime,
          sandboxService,
          app.log,
          Math.random,
          'ou_sandbox_bot',
          async () => false,
          options.cardMappings,
          options.config,
          options.askUserQuestion,
          resolvedOutputPlugins,
          resolvedPluginAdapters,
          turnTracker,
          DEFAULT_POST_CALLBACK_CARD_PATCH_DELAY_MS,
          lineage,
          resolveRunningTasks
        )
      : undefined);
    try {
      const coordResult = coordinator ? await coordinator.handleReaction(reaction, botConfig) : undefined;
      if (coordResult?.handled) {
        return { ...coordResult, ackReplies, updatedCardsCount: updatedCards.length };
      }
      const auxResult = await handleAuxiliaryReactionConfirmation(reaction, botConfig, sandboxService);
      return { ...(auxResult ?? coordResult ?? { handled: false, outcome: 'ignored', reason: 'not_target_message', messageId: reaction.messageId }), ackReplies, updatedCardsCount: updatedCards.length };
    } finally {
      if (coordinator && coordinator !== listener.coordinatorFor?.(botConfig.appId)) {
        coordinator.stop();
      }
    }
  });
  app.post<{ Body: { appId?: string; highRiskPattern?: string } }>('/api/lark/hooks/install', async (request, reply) => {
    try {
      const config = await readLarkConfig(options.config, request.body?.appId);
      if (!config) throw new LarkServiceError('LARK_BOT_NOT_FOUND', 'Unknown Lark bot', 404);
      const pattern = request.body?.highRiskPattern === undefined ? config.highRiskPattern : request.body.highRiskPattern.trim() || defaultHighRiskPattern;
      const patternValidation = validateHighRiskPattern(pattern);
      if (!patternValidation.valid) throw new LarkServiceError('INVALID_HIGH_RISK_PATTERN', patternValidation.error, 400);
      const hook = await installLarkHook(config.defaultAgentId, config.workspace);
      const saved = await saveLarkConfig(options.config, options.agents, {
        stage: 'agent',
        originalAppId: config.appId,
        ...(request.body?.highRiskPattern !== undefined ? { highRiskPattern: request.body.highRiskPattern } : {}),
        gateEnabled: true,
        hardGateEnabled: false,
        hookTrustConfirmed: true
      });
      if (!listeningDisabled) await syncListeners(saved);
      return hook;
    } catch (error) {
      if (error instanceof LarkServiceError) return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
      throw error;
    }
  });
  app.put<{ Body: SaveLarkConfigRequest }>('/api/lark/config', async (request, reply) => {
    try {
      let input = request.body ?? {};
      if (input.stage === 'lark') {
        const existing = input.originalAppId ? await readLarkConfig(options.config, input.originalAppId) : undefined;
        const bot = createLarkCardService(env, fetcher, resolveCandidateAuthInput(input, existing));
        const info = await bot.getBotInfo();
        const allowedUsers = input.allowedUsers ?? existing?.allowedUsers ?? [];
        const allowedEmails = input.allowedEmails ?? existing?.allowedEmails ?? [];
        if (input.allowedUserNames === undefined && !allowedUsers.length && allowedEmails.length) await bot.checkIdentityResolution();
        input = {
          ...input,
          ...(input.allowedUserNames !== undefined ? { allowedEmails: [] } : {}),
          name: info.appName,
          // 放在展开之后：头像以服务端取到的为准，客户端传什么都不作数。
          avatarUrl: info.avatarUrl,
          listening: input.listening ?? existing?.listening ?? false
        };
      }
      if (input.stage === 'agent') {
        const existing = input.originalAppId ? await readLarkConfig(options.config, input.originalAppId) : undefined;
        const highRiskAllowedUsers = input.highRiskAllowedUsers ?? existing?.highRiskAllowedUsers ?? [];
        const highRiskAllowedEmails = input.highRiskAllowedEmails ?? existing?.highRiskAllowedEmails ?? [];
        const gateEnabled = input.gateEnabled ?? existing?.gateEnabled ?? false;
        if (input.highRiskAllowedUserNames === undefined && gateEnabled && !highRiskAllowedUsers.length && highRiskAllowedEmails.length && existing) {
          await createLarkCardService(env, fetcher, toLarkBotAuthInput(existing)).checkIdentityResolution();
        }
        if (input.highRiskAllowedUserNames !== undefined) input = { ...input, highRiskAllowedEmails: [] };
      }
      if (input.hardGateEnabled === true) {
        const existing = input.originalAppId ? await readLarkConfig(options.config, input.originalAppId) : undefined;
        const hook = await larkHookStatus(input.defaultAgentId ?? existing?.defaultAgentId, input.workspace ?? existing?.workspace);
        if (!hook.supported || !hook.installed || !hook.writable) throw new LarkServiceError('HARD_GATE_NOT_READY', hook.reason ?? 'Install the selected Agent hook before enabling the hard gate', 409);
      }
      const saved = await saveLarkConfig(options.config, options.agents, listeningDisabled ? { ...input, listening: undefined } : input);
      chatCache.invalidate(input.originalAppId || input.appId);
      clearFallbackCoordinator(input.originalAppId || input.appId);
      if (!listeningDisabled) await syncListeners(saved);
      if (!options.service) service = undefined;
      await options.larkAvatar?.refreshReactionSourceStatus();
      return buildPublicLarkConfigs(saved);
    } catch (error) {
      if (error instanceof LarkServiceError) return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
      throw error;
    }
  });
  app.delete<{ Params: { appId: string } }>('/api/lark/config/:appId', async (request, reply) => {
    try {
      const saved = await deleteLarkConfig(options.config, request.params.appId);
      chatCache.invalidate(request.params.appId);
      clearFallbackCoordinator(request.params.appId);
      if (!listeningDisabled) await syncListeners(saved);
      if (!options.service) service = undefined;
      await options.larkAvatar?.refreshReactionSourceStatus();
      return buildPublicLarkConfigs(saved);
    } catch (error) {
      if (error instanceof LarkServiceError) return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
      throw error;
    }
  });
  app.post<{ Body: LarkSendRequest }>('/api/lark/send', async (request, reply) => {
    const { bot, botAppId, ...input } = request.body ?? {};
    const runningTasks = input.runningTasks ?? (input.sessionId ? await resolveRunningTasksSafely(resolveRunningTasks, input.sessionId) : []);
    const explicitMentionOpenId = normalizeLarkMentionOpenId(input.mentionOpenId);
    const botConfig = botAppId || !bot ? await readLarkConfig(options.config, botAppId) : undefined;
    const allowAutoMention = shouldMentionLarkCard({
      state: input.state ?? 'running',
      mentionOnProgressCard: botConfig?.mentionOnProgressCard
    });
    const mentionOpenId = explicitMentionOpenId
      ?? (allowAutoMention
        ? (input.receiveIdType === 'open_id' ? normalizeLarkMentionOpenId(input.receiveId) : undefined)
          ?? (input.sessionId
            ? await readLarkSessionInitiator({
                sessionId: input.sessionId,
                turnTracker,
                cardMappings: options.cardMappings,
                lineage: lineage()
              })
            : undefined)
        : undefined);
    try {
      return await (await resolveService(bot, botAppId)).send({
        ...input,
        ...(mentionOpenId ? { mentionOpenId } : {}),
        ...(runningTasks.length ? { runningTasks } : {}),
        sourceBadge: input.sourceBadge ?? buildLarkApiSourceBadge()
      });
    }
    catch (error) {
      if (error instanceof LarkServiceError) return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
      throw error;
    }
  });
  const bindingChatNameMisses = new Map<string, number>();
  const resolveBindingChatName = async (
    appId: string,
    chatId: string,
    chatType: 'group' | 'p2p',
    boundByOpenId?: string
  ): Promise<string | undefined> => {
    const cacheKey = `${appId}:${chatId}`;
    const missedUntil = bindingChatNameMisses.get(cacheKey);
    if (missedUntil && missedUntil > Date.now()) return undefined;
    try {
      const botService = await resolveService(undefined, appId);
      const lookup = (async () => {
        if (chatType === 'p2p') {
          if (boundByOpenId?.startsWith('ou_') && typeof botService.getUserName === 'function') {
            const userName = (await botService.getUserName(boundByOpenId))?.trim();
            return userName ? `${userName} 的私聊` : undefined;
          }
          return undefined;
        }
        if (chatId.startsWith('oc_') && typeof botService.getChat === 'function') {
          const chat = await botService.getChat(chatId);
          return chat?.name?.trim() || undefined;
        }
        return undefined;
      })();
      const name = await Promise.race([
        lookup,
        new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 2_500))
      ]);
      if (name) {
        bindingChatNameMisses.delete(cacheKey);
        return name;
      }
      bindingChatNameMisses.set(cacheKey, Date.now() + 60_000);
      return undefined;
    } catch {
      bindingChatNameMisses.set(cacheKey, Date.now() + 60_000);
      return undefined;
    }
  };

  app.get<{ Querystring: { appId?: string; cwd?: string } }>('/api/lark/project-bindings', async request => {
    if (!projectBindings) return { bindings: [] };
    const appId = request.query?.appId?.trim();
    const cwd = request.query?.cwd?.trim();
    const configs = await readLarkConfigs(options.config).catch(() => []);
    const botNames = new Map(configs.map(item => [item.appId, item.name ?? item.appId]));
    const appIds = appId ? [appId] : configs.map(item => item.appId);
    const items = cwd
      ? (await projectBindings.listBindingsByCwd(cwd)).filter(item => !appId || item.appId === appId)
      : (await Promise.all(appIds.map(id => projectBindings.listBindings(id)))).flat()
          .sort((a, b) => b.boundAt.localeCompare(a.boundAt));
    const hydrated = await Promise.all(items.map(async item => {
      if (item.chatName?.trim()) return item;
      const resolvedName = await resolveBindingChatName(item.appId, item.chatId, item.chatType, item.boundByOpenId);
      if (!resolvedName) return item;
      const persisted = await projectBindings.updateChatName(item.appId, item.chatId, resolvedName).catch(() => undefined);
      return persisted ?? { ...item, chatName: resolvedName };
    }));
    return {
      bindings: hydrated.map(item => ({
        ...item,
        botName: botNames.get(item.appId) ?? item.appId
      }))
    };
  });

  app.put<{
    Body: {
      appId?: string;
      chatId?: string;
      chatType?: 'group' | 'p2p';
      chatName?: string;
      cwd?: string;
      projectName?: string;
      createIfMissing?: boolean;
      defaultAgentId?: string;
      syncWebTurns?: boolean;
      description?: string;
    };
  }>('/api/lark/project-bindings', async (request, reply) => {
    if (!projectBindings) {
      return reply.code(503).send({ error: { code: 'LARK_PROJECT_BINDING_UNAVAILABLE', message: '项目绑定服务不可用' } });
    }
    const body = request.body ?? {};
    const appId = body.appId?.trim();
    const chatId = body.chatId?.trim();
    if (!appId || !chatId) {
      return reply.code(400).send({ error: { code: 'INVALID_REQUEST', message: '请提供 appId 和 chatId' } });
    }
    const botConfig = await readLarkConfig(options.config, appId);
    if (!botConfig) {
      return reply.code(404).send({ error: { code: 'LARK_BOT_NOT_FOUND', message: `未找到飞书机器人：${appId}` } });
    }
    const chatType: 'group' | 'p2p' = body.chatType === 'p2p' ? 'p2p' : 'group';
    const resolvedChatName = body.chatName?.trim() || await resolveBindingChatName(appId, chatId, chatType);
    try {
      if (body.createIfMissing || (body.projectName?.trim() && !body.cwd?.trim())) {
        const name = body.projectName?.trim();
        if (!name) {
          return reply.code(400).send({ error: { code: 'INVALID_REQUEST', message: '新建项目时请提供 projectName' } });
        }
        return await projectBindings.createAndBind({
          appId,
          chatId,
          chatType,
          ...(resolvedChatName ? { chatName: resolvedChatName } : {}),
          projectName: name,
          ...(body.defaultAgentId?.trim() ? { defaultAgentId: body.defaultAgentId.trim() } : {}),
          ...(typeof body.syncWebTurns === 'boolean' ? { syncWebTurns: body.syncWebTurns } : {}),
          ...(body.description?.trim() ? { description: body.description.trim() } : {}),
          botConfig
        });
      }
      const cwd = body.cwd?.trim();
      if (!cwd) {
        return reply.code(400).send({ error: { code: 'INVALID_REQUEST', message: '请提供要绑定的项目路径 cwd，或提供 projectName 以新建项目' } });
      }
      return await projectBindings.bindExistingPath({
        appId,
        chatId,
        chatType,
        ...(resolvedChatName ? { chatName: resolvedChatName } : {}),
        cwd,
        ...(body.defaultAgentId?.trim() ? { defaultAgentId: body.defaultAgentId.trim() } : {}),
        ...(typeof body.syncWebTurns === 'boolean' ? { syncWebTurns: body.syncWebTurns } : {}),
        allowArbitraryPath: true,
        botConfig
      });
    } catch (error) {
      if (error instanceof LarkServiceError) {
        return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
      }
      return reply.code(400).send({ error: { code: 'LARK_PROJECT_BIND_FAILED', message: error instanceof Error ? error.message : String(error) } });
    }
  });

  app.patch<{
    Body: { appId?: string; chatId?: string; syncWebTurns?: boolean | null };
  }>('/api/lark/project-bindings', async (request, reply) => {
    if (!projectBindings) {
      return reply.code(503).send({ error: { code: 'LARK_PROJECT_BINDING_UNAVAILABLE', message: '项目绑定服务不可用' } });
    }
    const appId = request.body?.appId?.trim();
    const chatId = request.body?.chatId?.trim();
    const syncWebTurns = request.body?.syncWebTurns;
    if (!appId || !chatId || (typeof syncWebTurns !== 'boolean' && syncWebTurns !== null)) {
      return reply.code(400).send({ error: { code: 'INVALID_REQUEST', message: '请提供 appId、chatId 和 syncWebTurns（true/false/null）' } });
    }
    const updated = await projectBindings.updateSyncWebTurns(appId, chatId, syncWebTurns);
    if (!updated) {
      return reply.code(404).send({ error: { code: 'LARK_PROJECT_BINDING_NOT_FOUND', message: '未找到对应的飞书项目绑定' } });
    }
    return { binding: updated };
  });

  app.delete<{
    Querystring: { appId?: string; chatId?: string };
    Body?: { appId?: string; chatId?: string };
  }>('/api/lark/project-bindings', async (request, reply) => {
    if (!projectBindings) {
      return reply.code(503).send({ error: { code: 'LARK_PROJECT_BINDING_UNAVAILABLE', message: '项目绑定服务不可用' } });
    }
    const appId = (request.body?.appId ?? request.query?.appId ?? '').trim();
    const chatId = (request.body?.chatId ?? request.query?.chatId ?? '').trim();
    if (!appId || !chatId) {
      return reply.code(400).send({ error: { code: 'INVALID_REQUEST', message: '请提供 appId 和 chatId' } });
    }
    const removed = await projectBindings.unbind(appId, chatId);
    return { removed };
  });

  app.post<{ Body: LarkUpdateRequest }>('/api/lark/update', async (request, reply) => {
    const { bot, botAppId, ...input } = request.body ?? ({} as LarkUpdateRequest);
    const runningTasks = input.runningTasks ?? (input.sessionId ? await resolveRunningTasksSafely(resolveRunningTasks, input.sessionId) : []);
    const explicitMentionOpenId = normalizeLarkMentionOpenId(input.mentionOpenId);
    const botConfig = botAppId || !bot ? await readLarkConfig(options.config, botAppId) : undefined;
    const allowAutoMention = shouldMentionLarkCard({
      state: input.state ?? 'running',
      mentionOnProgressCard: botConfig?.mentionOnProgressCard
    });
    const mentionOpenId = explicitMentionOpenId
      ?? (allowAutoMention && input.sessionId
        ? await readLarkSessionInitiator({
            sessionId: input.sessionId,
            turnTracker,
            cardMappings: options.cardMappings,
            lineage: lineage()
          })
        : undefined);
    try {
      return await (await resolveService(bot, botAppId)).update({
        ...(input as LarkUpdateInput),
        ...(mentionOpenId ? { mentionOpenId } : {}),
        ...(runningTasks.length ? { runningTasks } : {}),
        sourceBadge: input.sourceBadge ?? buildLarkApiSourceBadge()
      });
    }
    catch (error) {
      if (error instanceof LarkServiceError) return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
      throw error;
    }
  });
}
