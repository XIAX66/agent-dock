import {
  findLarkReactionEmoji,
  isValidLarkOpenId,
  MAX_LARK_REACTION_TRIGGER_EMOJIS,
  normalizeLarkReactionEmoji,
  type ConfigRepository
} from '@agent-dock/agent-dock-shared';
import type { LarkReactionRoute } from '../lark-avatar/reaction-trigger.js';
import { resolveLarkAccessConfig } from './access-config.js';
import {
  readLarkReactionTriggerMigrationState,
  resolveEffectiveBotReactionTriggerConfig,
  updateBotReactionTrigger,
  type LarkBotReactionTriggerConfig,
  type LarkBotReactionTriggerConfigInput,
  type LegacyAvatarReactionConfigLike,
  type StoredLarkConfig
} from './config.js';
import { reactionTriggerAuditSummary, recordReactionTriggerAudit } from './reaction-trigger-config.js';
import { LarkServiceError, type LarkCardService } from './service.js';

/**
 * 飞书内轻量表情触发配置命令与交互卡片（Issue #159）：
 * - 仅承接高频 4 项闭环：启用开关、增删触发表情、切换路由（询问 / 主会话 / 独立轮次）、回发飞书开关；
 * - 严格管理员鉴权（应用创建者 / `projectOwnerOpenId` / 高权限白名单）；普通成员仅可贴表情触发任务，
 *   禁止修改配置；每次变更与越权拒绝均写入审计日志。
 */

export type LarkReactionTriggerCommand =
  | { kind: 'status' }
  | { kind: 'help'; invalidArg?: string }
  | { kind: 'toggle'; enabled: boolean }
  | { kind: 'emoji_add'; emojis: string[] }
  | { kind: 'emoji_remove'; emojis: string[] }
  | { kind: 'emoji_set'; emojis: string[] }
  | { kind: 'emoji_clear' }
  | { kind: 'route'; route: LarkReactionRoute }
  | { kind: 'reply'; enabled: boolean; replyMode?: 'reply' | 'thread' };

export const LARK_REACTION_TRIGGER_CARD_ACTIONS = [
  'reaction_trigger_toggle',
  'reaction_trigger_emoji_toggle',
  'reaction_trigger_emoji_add',
  'reaction_trigger_emoji_clear',
  'reaction_trigger_route',
  'reaction_trigger_reply_toggle'
] as const;

export type LarkReactionTriggerCardAction = (typeof LARK_REACTION_TRIGGER_CARD_ACTIONS)[number];

export function isLarkReactionTriggerCardAction(action: unknown): action is LarkReactionTriggerCardAction {
  return typeof action === 'string'
    && (LARK_REACTION_TRIGGER_CARD_ACTIONS as readonly string[]).includes(action);
}

export function isLarkReactionTriggerMutationCommand(command: LarkReactionTriggerCommand): boolean {
  return command.kind !== 'status' && command.kind !== 'help';
}

const ON_TOKENS = new Set(['on', 'enable', 'enabled', 'true', '1', '开', '开启']);
const OFF_TOKENS = new Set(['off', 'disable', 'disabled', 'false', '0', '关', '关闭']);
const STATUS_TOKENS = new Set(['status', 'card', 'info', 'show', '状态', '设置', '面板']);
const HELP_TOKENS = new Set(['help', '?', '帮助']);

const ROUTE_ALIASES: Record<string, LarkReactionRoute> = {
  main: 'main',
  主会话: 'main',
  independent: 'independent',
  ind: 'independent',
  独立: 'independent',
  独立轮次: 'independent',
  独立会话: 'independent',
  ask: 'ask',
  询问: 'ask',
  先询问: 'ask'
};

const QUICK_CARD_EMOJIS = ['OK', 'THUMBSUP', 'DONE', 'HEART', 'Fire', 'Pin'] as const;
const DEFAULT_ON_EMOJI = 'OK';

function splitEmojiTokens(raw: string): string[] {
  return raw
    .split(/[\s,，、;；]+/)
    .map(item => item.trim())
    .filter(Boolean);
}

/**
 * 解析飞书内表情触发快捷指令：
 * 支持 `/reaction`、`/emoji-trigger`、`/表情触发` 三个入口；
 * 仅在消息以命令前缀开头时命中，绝不误拦截普通对话。
 */
export function parseLarkReactionTriggerCommand(rawText: string | undefined): LarkReactionTriggerCommand | undefined {
  const trimmed = (rawText ?? '').trim();
  if (!trimmed) return undefined;
  const match = /^\/(?:reaction|emoji-trigger|表情触发)(?:\s+([\s\S]+))?$/i.exec(trimmed);
  if (!match) return undefined;
  const rest = (match[1] ?? '').trim();
  if (!rest) return { kind: 'status' };

  const spaceIdx = rest.search(/\s/);
  const subRaw = spaceIdx === -1 ? rest : rest.slice(0, spaceIdx);
  const sub = subRaw.toLowerCase();
  const tail = spaceIdx === -1 ? '' : rest.slice(spaceIdx + 1).trim();

  if (STATUS_TOKENS.has(sub) && !tail) return { kind: 'status' };
  if (HELP_TOKENS.has(sub)) return { kind: 'help' };
  if (ON_TOKENS.has(sub) && !tail) return { kind: 'toggle', enabled: true };
  if (OFF_TOKENS.has(sub) && !tail) return { kind: 'toggle', enabled: false };

  if (sub === 'emoji' || sub === 'emojis' || sub === '表情') {
    if (!tail) return { kind: 'status' };
    const tailSpace = tail.search(/\s/);
    const opRaw = tailSpace === -1 ? tail : tail.slice(0, tailSpace);
    const op = opRaw.toLowerCase();
    const args = tailSpace === -1 ? '' : tail.slice(tailSpace + 1).trim();

    if (op === 'clear' || op === '清空') {
      return { kind: 'emoji_clear' };
    }
    if (op === 'add' || op === '+' || op === '添加' || op === '新增') {
      const emojis = splitEmojiTokens(args);
      return emojis.length ? { kind: 'emoji_add', emojis } : { kind: 'help', invalidArg: tail };
    }
    if (op === 'remove' || op === 'rm' || op === 'del' || op === 'delete' || op === '-' || op === '移除' || op === '删除') {
      const emojis = splitEmojiTokens(args);
      return emojis.length ? { kind: 'emoji_remove', emojis } : { kind: 'help', invalidArg: tail };
    }
    if (op === 'set' || op === '=' || op === '设为' || op === '设置') {
      const emojis = splitEmojiTokens(args);
      return emojis.length ? { kind: 'emoji_set', emojis } : { kind: 'help', invalidArg: tail };
    }
    // 简写：`/reaction emoji HEART` 等价于 add
    const direct = splitEmojiTokens(tail);
    return direct.length ? { kind: 'emoji_add', emojis: direct } : { kind: 'help', invalidArg: tail };
  }

  if (sub === 'add' || sub === '+') {
    const emojis = splitEmojiTokens(tail);
    return emojis.length ? { kind: 'emoji_add', emojis } : { kind: 'help', invalidArg: rest };
  }
  if (sub === 'remove' || sub === 'del' || sub === '-') {
    const emojis = splitEmojiTokens(tail);
    return emojis.length ? { kind: 'emoji_remove', emojis } : { kind: 'help', invalidArg: rest };
  }

  if (sub === 'route' || sub === '路由') {
    const target = ROUTE_ALIASES[tail.toLowerCase()] ?? ROUTE_ALIASES[tail];
    return target ? { kind: 'route', route: target } : { kind: 'help', invalidArg: rest };
  }

  if (sub === 'reply' || sub === '回发' || sub === '回复') {
    const tokens = tail.split(/\s+/).filter(Boolean);
    const first = (tokens[0] ?? '').toLowerCase();
    if (ON_TOKENS.has(first)) {
      const second = (tokens[1] ?? '').toLowerCase();
      const replyMode = second === 'thread' || second === '话题'
        ? 'thread'
        : second === 'reply' || second === 'quote' || second === '引用'
          ? 'reply'
          : undefined;
      return { kind: 'reply', enabled: true, ...(replyMode ? { replyMode } : {}) };
    }
    if (OFF_TOKENS.has(first)) {
      return { kind: 'reply', enabled: false };
    }
    if (first === 'thread' || first === '话题') {
      return { kind: 'reply', enabled: true, replyMode: 'thread' };
    }
    if (first === 'quote' || first === '引用') {
      return { kind: 'reply', enabled: true, replyMode: 'reply' };
    }
    return { kind: 'help', invalidArg: rest };
  }

  return { kind: 'help', invalidArg: rest };
}

export type ReactionTriggerAdminRole = 'project_owner' | 'high_risk_admin' | 'app_owner';

export type ReactionTriggerAdminCheck =
  | { ok: true; role: ReactionTriggerAdminRole; operatorOpenId: string }
  | { ok: false; reason: string };

/**
 * 飞书内表情触发配置管理员鉴权（Issue #159）：
 * 仅允许以下三类高权限管理员修改机器人表情触发规则，其他普通成员一律 fail-closed：
 * 1. 显式配置的 `projectOwnerOpenId`；
 * 2. 高权限白名单（`highRiskAllowedUsers` / `highRiskAllowedUserNames` / `highRiskAllowedEmails`）；
 * 3. 飞书自建应用创建者（`getAppOwner()` / `resolveAppOwnerOpenId()`）。
 */
export async function verifyLarkReactionTriggerAdmin(input: {
  config: StoredLarkConfig;
  operatorOpenId?: string;
  botSender?: boolean;
  service?: Partial<Pick<LarkCardService, 'getAppOwner' | 'getUserEmails' | 'resolveChatUsersByNames' | 'resolveChatUsersByNamesDetailed'>>;
  resolveAppOwnerOpenId?: () => Promise<string | undefined>;
  repository?: ConfigRepository;
  log?: { warn(details: unknown, message?: string): void };
}): Promise<ReactionTriggerAdminCheck> {
  const cleanOperator = input.operatorOpenId?.trim();
  if (input.botSender || !cleanOperator || !cleanOperator.startsWith('ou_')) {
    return {
      ok: false,
      reason: '无权修改表情触发配置：仅机器人创建者、项目管理员或高权限白名单成员可修改；普通成员仍可贴表情触发任务。'
    };
  }

  // 1. 显式指定的项目/机器人管理员 open_id
  const configuredOwner = input.config.projectOwnerOpenId?.trim();
  if (configuredOwner && configuredOwner.startsWith('ou_') && configuredOwner === cleanOperator) {
    return { ok: true, role: 'project_owner', operatorOpenId: cleanOperator };
  }

  // 2. 高权限白名单（highRiskAllowedUsers / highRiskAllowedUserNames / highRiskAllowedEmails）
  let effectiveConfig = input.config;
  if (effectiveConfig.highRiskAllowedUsers?.some(user => user.openId === cleanOperator)) {
    return { ok: true, role: 'high_risk_admin', operatorOpenId: cleanOperator };
  }
  if (effectiveConfig.highRiskAllowedUserNames?.some(entry => isValidLarkOpenId(entry) && entry.trim() === cleanOperator)) {
    return { ok: true, role: 'high_risk_admin', operatorOpenId: cleanOperator };
  }
  if (
    effectiveConfig.highRiskAllowedUserNames?.length
    && (input.service?.resolveChatUsersByNames || input.service?.resolveChatUsersByNamesDetailed)
  ) {
    try {
      if (effectiveConfig.gateEnabled && input.repository?.compareAndSet && input.service?.resolveChatUsersByNames) {
        effectiveConfig = await resolveLarkAccessConfig(
          effectiveConfig,
          input.service as Pick<LarkCardService, 'resolveChatUsersByNames'> & Partial<Pick<LarkCardService, 'resolveChatUsersByNamesDetailed'>>,
          'user',
          input.repository,
          { actorOpenId: cleanOperator, ...(input.log ? { log: input.log } : {}) }
        );
        if (effectiveConfig.highRiskAllowedUsers?.some(user => user.openId === cleanOperator)) {
          return { ok: true, role: 'high_risk_admin', operatorOpenId: cleanOperator };
        }
      } else if (input.service?.resolveChatUsersByNamesDetailed) {
        const detail = await input.service.resolveChatUsersByNamesDetailed(effectiveConfig.highRiskAllowedUserNames);
        if (detail.resolved.some(user => user.openId === cleanOperator)) {
          return { ok: true, role: 'high_risk_admin', operatorOpenId: cleanOperator };
        }
      } else if (input.service?.resolveChatUsersByNames) {
        const resolved = await input.service.resolveChatUsersByNames(effectiveConfig.highRiskAllowedUserNames);
        if (resolved.some(user => user.openId === cleanOperator)) {
          return { ok: true, role: 'high_risk_admin', operatorOpenId: cleanOperator };
        }
      }
    } catch (error) {
      input.log?.warn({ error, appId: input.config.appId, operatorOpenId: cleanOperator }, '解析高权限白名单姓名失败，继续校验应用创建者身份');
    }
  }
  if (effectiveConfig.highRiskAllowedEmails?.length && input.service?.getUserEmails) {
    try {
      const emails = await input.service.getUserEmails(cleanOperator);
      if (emails.some(email => effectiveConfig.highRiskAllowedEmails.includes(email.trim().toLowerCase()))) {
        return { ok: true, role: 'high_risk_admin', operatorOpenId: cleanOperator };
      }
    } catch (error) {
      input.log?.warn({ error, appId: input.config.appId, operatorOpenId: cleanOperator }, '校验高权限白名单邮箱失败，继续校验应用创建者身份');
    }
  }

  // 3. 飞书应用创建者
  let appOwnerOpenId: string | undefined;
  try {
    if (input.resolveAppOwnerOpenId) {
      appOwnerOpenId = await input.resolveAppOwnerOpenId();
    } else if (input.service?.getAppOwner) {
      appOwnerOpenId = (await input.service.getAppOwner()).openId;
    }
  } catch (error) {
    input.log?.warn({ error, appId: input.config.appId }, '获取飞书应用创建者失败，表情触发配置按 fail-closed 拦截');
  }
  if (appOwnerOpenId && appOwnerOpenId.trim() === cleanOperator) {
    return { ok: true, role: 'app_owner', operatorOpenId: cleanOperator };
  }

  const hasAnyAdminSource = Boolean(
    (configuredOwner && configuredOwner.startsWith('ou_'))
    || effectiveConfig.highRiskAllowedUsers?.length
    || effectiveConfig.highRiskAllowedUserNames?.length
    || effectiveConfig.highRiskAllowedEmails?.length
    || appOwnerOpenId
  );
  if (!hasAnyAdminSource) {
    return {
      ok: false,
      reason: '无法识别机器人管理员身份（请确认应用已开通 application:application:self_manage 权限，或在 Web 飞书机器人设置中配置「项目管理员 open_id」或高权限白名单），已按安全策略拦截修改。'
    };
  }
  return {
    ok: false,
    reason: '无权修改表情触发配置：仅机器人创建者、项目管理员或高权限白名单成员可修改；普通成员仍可贴表情触发任务。'
  };
}

function formatEmojiDisplay(code: string): string {
  const found = findLarkReactionEmoji(code);
  return found ? `${found.emoji} ${found.code}` : code;
}

function formatRouteLabel(route: LarkReactionRoute): string {
  if (route === 'ask') return '先询问';
  if (route === 'independent') return '独立轮次';
  return '主会话';
}

export function buildReactionTriggerHelpCard(botName: string): Record<string, unknown> {
  const lines = [
    `**机器人「${botName}」表情触发快捷指令**`,
    '- `/reaction` 或 `/表情触发` — 打开快捷设置卡（查看或点按修改）',
    '- `/reaction on` / `/reaction off` — 开启或关闭本机器人表情触发',
    '- `/reaction emoji add HEART OK` — 添加触发表情（支持飞书代码与常见 emoji，最多 10 个）',
    '- `/reaction emoji remove OK` — 移除指定触发表情',
    '- `/reaction emoji set HEART` — 覆盖设置触发表情列表',
    '- `/reaction route ask|main|independent` — 切换命中路由（先询问 / 主会话 / 独立轮次）',
    '- `/reaction reply on|off` — 开启或关闭结果静默发回飞书'
  ];
  return {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: 'blue',
      title: { tag: 'plain_text', content: `✨ 表情触发命令帮助 · ${botName}` }
    },
    body: {
      elements: [
        { tag: 'markdown', content: lines.join('\n') },
        {
          tag: 'markdown',
          content: '<font color="grey">权限说明：修改配置仅限机器人创建者 / 项目管理员 / 高权限白名单成员；普通成员仍可贴表情触发任务。高级策略（多机器人定向、会话复用粒度等）可在 Web 设置中心调整。</font>'
        }
      ]
    }
  };
}

export function buildReactionTriggerDeniedCard(botName: string, reason: string): Record<string, unknown> {
  return {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: 'orange',
      title: { tag: 'plain_text', content: `🔒 无权修改表情触发配置 · ${botName}` }
    },
    body: {
      elements: [
        { tag: 'markdown', content: `**操作已拦截**\n\n${reason}` },
        {
          tag: 'markdown',
          content: '<font color="grey">提示：你可以发送 `/reaction status` 查看当前配置，或直接给消息贴指定表情触发任务。</font>'
        }
      ]
    }
  };
}

/**
 * 构建面向飞书内高频闭环的轻量交互设置卡（Schema 2.0）：
 * 仅展示 4 项高频设置：开关、触发表情、路由、回发开关。
 */
export function buildReactionTriggerConfigCard(input: {
  appId: string;
  botName: string;
  config: LarkBotReactionTriggerConfig;
  isAdmin: boolean;
  notice?: string;
  chatId?: string;
}): Record<string, unknown> {
  const { appId, botName, config, isAdmin, notice, chatId } = input;
  const emojiListText = config.emojis.length > 0
    ? config.emojis.map(formatEmojiDisplay).join(' · ')
    : '未设置（开启时至少需要 1 个）';
  const summaryLines = [
    ...(notice ? [notice, ''] : []),
    `**当前机器人**：\`${botName}\`（本机器人独立生效）`,
    `- **触发开关**：${config.enabled ? '🟢 已开启' : '⚪ 已关闭'}`,
    `- **触发表情**：${emojiListText}（${config.emojis.length}/${MAX_LARK_REACTION_TRIGGER_EMOJIS}）`,
    `- **命中路由**：${formatRouteLabel(config.route)}`,
    `- **结果回发飞书**：${config.replyEnabled ? `开启（${config.replyMode === 'thread' ? '开话题' : '引用回复'}）` : '关闭（仅本地留存）'}`
  ];

  const elements: Array<Record<string, unknown>> = [
    { tag: 'markdown', content: summaryLines.join('\n') }
  ];

  if (isAdmin) {
    const basePayload = {
      app_id: appId,
      ...(chatId ? { chat_id: chatId } : {})
    };

    elements.push({ tag: 'hr', margin: '6px 0px 4px 0px' });

    // 1. 启用开关 + 回发开关
    elements.push({
      tag: 'column_set',
      flex_mode: 'flow',
      horizontal_spacing: '8px',
      columns: [
        {
          tag: 'column',
          width: 'auto',
          elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: config.enabled ? '⏸ 关闭表情触发' : '▶️ 开启表情触发' },
            type: config.enabled ? 'default' : 'primary',
            size: 'small',
            behaviors: [{
              type: 'callback',
              value: { ...basePayload, action: 'reaction_trigger_toggle', enabled: !config.enabled }
            }]
          }]
        },
        {
          tag: 'column',
          width: 'auto',
          elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: config.replyEnabled ? '🔇 关闭回发飞书' : '💬 开启回发飞书' },
            type: 'default',
            size: 'small',
            behaviors: [{
              type: 'callback',
              value: { ...basePayload, action: 'reaction_trigger_reply_toggle', reply_enabled: !config.replyEnabled }
            }]
          }]
        }
      ]
    });

    // 2. 命中后路由（先询问 / 主会话 / 独立轮次）
    elements.push({ tag: 'markdown', content: '**命中后路由**', margin: '4px 0px 0px 0px' });
    const routeButtons: Array<{ value: LarkReactionRoute; label: string }> = [
      { value: 'ask', label: '先询问' },
      { value: 'main', label: '主会话' },
      { value: 'independent', label: '独立轮次' }
    ];
    elements.push({
      tag: 'column_set',
      flex_mode: 'flow',
      horizontal_spacing: '8px',
      columns: routeButtons.map(item => ({
        tag: 'column',
        width: 'auto',
        elements: [{
          tag: 'button',
          text: { tag: 'plain_text', content: config.route === item.value ? `✓ ${item.label}` : item.label },
          type: config.route === item.value ? 'primary' : 'default',
          size: 'small',
          behaviors: [{
            type: 'callback',
            value: { ...basePayload, action: 'reaction_trigger_route', route: item.value }
          }]
        }]
      }))
    });

    // 3. 常用触发表情快捷增删（含已选自定义表情的移除）
    const activeKeys = new Set(config.emojis.map(code => code.toLowerCase()));
    const quickCodes = [...QUICK_CARD_EMOJIS];
    const customSelected = config.emojis.filter(code => !quickCodes.some(q => q.toLowerCase() === code.toLowerCase()));
    const chipCodes = [...quickCodes, ...customSelected.slice(0, 4)];
    elements.push({ tag: 'markdown', content: '**常用触发表情（点击增删）**', margin: '4px 0px 0px 0px' });
    elements.push({
      tag: 'column_set',
      flex_mode: 'flow',
      horizontal_spacing: '6px',
      columns: chipCodes.map(code => {
        const selected = activeKeys.has(code.toLowerCase());
        const found = findLarkReactionEmoji(code);
        const label = `${selected ? '✓ ' : ''}${found ? `${found.emoji} ${found.code}` : code}`;
        return {
          tag: 'column',
          width: 'auto',
          elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: label },
            type: selected ? 'primary' : 'default',
            size: 'small',
            behaviors: [{
              type: 'callback',
              value: { ...basePayload, action: 'reaction_trigger_emoji_toggle', emoji: code }
            }]
          }]
        };
      })
    });

    // 4. 添加自定义表情输入框
    elements.push({
      tag: 'form',
      name: 'reaction_emoji_add_form',
      element_id: 'reaction_emoji_add_form',
      direction: 'vertical',
      vertical_spacing: '6px',
      elements: [
        {
          tag: 'input',
          name: 'emoji_input',
          width: 'fill',
          placeholder: {
            tag: 'plain_text',
            content: '输入其他飞书表情代码或 emoji（如 PARTY / 🔥），支持逗号分隔'
          }
        },
        {
          tag: 'column_set',
          flex_mode: 'flow',
          horizontal_spacing: '8px',
          columns: [
            {
              tag: 'column',
              width: 'auto',
              elements: [{
                tag: 'button',
                name: 'reaction_emoji_add_submit',
                form_action_type: 'submit',
                type: 'default',
                size: 'small',
                text: { tag: 'plain_text', content: '➕ 添加表情' },
                behaviors: [{
                  type: 'callback',
                  value: { ...basePayload, action: 'reaction_trigger_emoji_add' }
                }]
              }]
            },
            ...(config.emojis.length > 0 ? [{
              tag: 'column',
              width: 'auto',
              elements: [{
                tag: 'button',
                name: 'reaction_emoji_clear_btn',
                type: 'danger',
                size: 'small',
                text: { tag: 'plain_text', content: '清空表情' },
                behaviors: [{
                  type: 'callback',
                  value: { ...basePayload, action: 'reaction_trigger_emoji_clear' }
                }]
              }]
            }] : [])
          ]
        }
      ]
    });
  }

  elements.push({
    tag: 'markdown',
    content: isAdmin
      ? '<font color="grey">所有修改仅对当前机器人立即生效并记录审计日志；高级策略（多机器人定向/仲裁、独立会话粒度）请在 Web 设置中心配置。</font>'
      : '<font color="grey">只读视图：仅机器人创建者、项目管理员或高权限白名单成员可修改；普通成员可直接贴表情触发任务。</font>'
  });

  return {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: config.enabled ? 'green' : 'blue',
      title: { tag: 'plain_text', content: `✨ 表情触发快捷设置 · ${botName}` }
    },
    body: { elements }
  };
}

function normalizeEmojiInputsOrThrow(rawTokens: readonly string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const token of rawTokens) {
    const normalized = normalizeLarkReactionEmoji(token);
    if (!normalized) {
      throw new LarkServiceError(
        'INVALID_REACTION_TRIGGER_CONFIG',
        `无法识别表情「${token}」，请输入飞书表情代码（如 HEART / OK / DONE / Fire）或常见 emoji`,
        400
      );
    }
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(normalized);
  }
  return result;
}

export interface ExecuteReactionTriggerCommandResult {
  ok: boolean;
  card: Record<string, unknown>;
  mutated: boolean;
  updatedConfigs?: StoredLarkConfig[];
}

export async function executeLarkReactionTriggerCommand(input: {
  command: LarkReactionTriggerCommand;
  config: StoredLarkConfig;
  chatId: string;
  operatorOpenId?: string;
  botSender?: boolean;
  repository?: ConfigRepository;
  legacyAvatarConfig?: LegacyAvatarReactionConfigLike | null;
  service?: Partial<Pick<LarkCardService, 'getAppOwner' | 'getUserEmails' | 'resolveChatUsersByNames' | 'resolveChatUsersByNamesDetailed'>>;
  resolveAppOwnerOpenId?: () => Promise<string | undefined>;
  log?: { info(details: unknown, message?: string): void; warn(details: unknown, message?: string): void };
}): Promise<ExecuteReactionTriggerCommandResult> {
  const botName = input.config.name?.trim() || input.config.appId;
  const migrationCompleted = Boolean(await readLarkReactionTriggerMigrationState(input.repository));
  const currentEffective = resolveEffectiveBotReactionTriggerConfig(input.config, input.legacyAvatarConfig, {
    migrationCompleted
  }).config;

  if (input.command.kind === 'help') {
    const card = buildReactionTriggerHelpCard(botName);
    return { ok: !input.command.invalidArg, card, mutated: false };
  }

  const adminCheck = await verifyLarkReactionTriggerAdmin({
    config: input.config,
    operatorOpenId: input.operatorOpenId,
    botSender: input.botSender,
    service: input.service,
    resolveAppOwnerOpenId: input.resolveAppOwnerOpenId,
    repository: input.repository,
    log: input.log
  });

  if (input.command.kind === 'status') {
    return {
      ok: true,
      mutated: false,
      card: buildReactionTriggerConfigCard({
        appId: input.config.appId,
        botName,
        config: currentEffective,
        isAdmin: adminCheck.ok,
        chatId: input.chatId
      })
    };
  }

  // 所有变更类命令必须通过管理员鉴权
  if (!adminCheck.ok) {
    await recordReactionTriggerAudit(input.repository, {
      appId: input.config.appId,
      botName,
      ...(input.operatorOpenId ? { operatorOpenId: input.operatorOpenId } : {}),
      channel: 'lark_command',
      chatId: input.chatId,
      action: input.command.kind,
      outcome: 'denied',
      detail: adminCheck.reason
    });
    input.log?.warn(
      {
        audit: 'lark.reaction_trigger.denied',
        channel: 'lark_command',
        appId: input.config.appId,
        chatId: input.chatId,
        operatorOpenId: input.operatorOpenId,
        action: input.command.kind
      },
      '飞书内非管理员尝试修改表情触发配置，已拒绝'
    );
    return {
      ok: false,
      mutated: false,
      card: buildReactionTriggerDeniedCard(botName, adminCheck.reason)
    };
  }

  if (!input.repository) {
    return {
      ok: false,
      mutated: false,
      card: buildReactionTriggerConfigCard({
        appId: input.config.appId,
        botName,
        config: currentEffective,
        isAdmin: true,
        chatId: input.chatId,
        notice: '⚠️ 当前实例未挂载持久化存储，无法保存表情触发配置。'
      })
    };
  }

  let patch: LarkBotReactionTriggerConfigInput;
  let notice: string;
  try {
    switch (input.command.kind) {
      case 'toggle': {
        const nextEmojis = input.command.enabled && currentEffective.emojis.length === 0
          ? [DEFAULT_ON_EMOJI]
          : currentEffective.emojis;
        patch = { enabled: input.command.enabled, emojis: nextEmojis };
        notice = input.command.enabled
          ? (currentEffective.emojis.length === 0
              ? `✅ 已开启表情触发（已自动添加默认表情 \`${DEFAULT_ON_EMOJI}\`）。`
              : '✅ 已开启本机器人表情触发。')
          : '⏸️ 已关闭本机器人表情触发。';
        break;
      }
      case 'emoji_add': {
        const additions = normalizeEmojiInputsOrThrow(input.command.emojis);
        const existingKeys = new Set(currentEffective.emojis.map(item => item.toLowerCase()));
        const nextEmojis = [...currentEffective.emojis];
        for (const code of additions) {
          if (existingKeys.has(code.toLowerCase())) continue;
          if (nextEmojis.length >= MAX_LARK_REACTION_TRIGGER_EMOJIS) {
            throw new LarkServiceError(
              'INVALID_REACTION_TRIGGER_CONFIG',
              `触发表情最多配置 ${MAX_LARK_REACTION_TRIGGER_EMOJIS} 个，请先移除部分后再添加`,
              400
            );
          }
          existingKeys.add(code.toLowerCase());
          nextEmojis.push(code);
        }
        patch = { emojis: nextEmojis };
        notice = `✅ 已更新触发表情：${nextEmojis.map(formatEmojiDisplay).join(' · ')}`;
        break;
      }
      case 'emoji_remove': {
        const removals = new Set(normalizeEmojiInputsOrThrow(input.command.emojis).map(item => item.toLowerCase()));
        const nextEmojis = currentEffective.emojis.filter(code => !removals.has(code.toLowerCase()));
        patch = { emojis: nextEmojis };
        notice = nextEmojis.length > 0
          ? `✅ 已移除指定表情，当前剩余：${nextEmojis.map(formatEmojiDisplay).join(' · ')}`
          : '✅ 已清空触发表情列表。';
        break;
      }
      case 'emoji_set': {
        const nextEmojis = normalizeEmojiInputsOrThrow(input.command.emojis);
        if (nextEmojis.length > MAX_LARK_REACTION_TRIGGER_EMOJIS) {
          throw new LarkServiceError(
            'INVALID_REACTION_TRIGGER_CONFIG',
            `触发表情最多配置 ${MAX_LARK_REACTION_TRIGGER_EMOJIS} 个`,
            400
          );
        }
        patch = { emojis: nextEmojis };
        notice = `✅ 已将触发表情设为：${nextEmojis.map(formatEmojiDisplay).join(' · ')}`;
        break;
      }
      case 'emoji_clear': {
        patch = { emojis: [] };
        notice = '✅ 已清空本机器人的触发表情列表。';
        break;
      }
      case 'route': {
        patch = { route: input.command.route };
        notice = `✅ 命中后路由已切换为「${formatRouteLabel(input.command.route)}」。`;
        break;
      }
      case 'reply': {
        patch = {
          replyEnabled: input.command.enabled,
          ...(input.command.replyMode ? { replyMode: input.command.replyMode } : {})
        };
        notice = input.command.enabled
          ? `✅ 已开启结果发回飞书${input.command.replyMode === 'thread' ? '（开话题）' : input.command.replyMode === 'reply' ? '（引用回复）' : ''}。`
          : '✅ 已关闭结果发回飞书（结果仅保存在 AgentDock 本地）。';
        break;
      }
    }

    const updated = await updateBotReactionTrigger(input.repository, input.config.appId, patch, {
      legacyAvatarConfig: input.legacyAvatarConfig,
      migrationCompleted
    });
    await recordReactionTriggerAudit(input.repository, {
      appId: input.config.appId,
      botName,
      operatorOpenId: adminCheck.operatorOpenId,
      adminRole: adminCheck.role,
      channel: 'lark_command',
      chatId: input.chatId,
      action: input.command.kind,
      outcome: 'applied',
      before: reactionTriggerAuditSummary(updated.before),
      after: reactionTriggerAuditSummary(updated.after)
    });
    input.log?.info(
      {
        audit: 'lark.reaction_trigger.updated',
        channel: 'lark_command',
        appId: input.config.appId,
        chatId: input.chatId,
        operatorOpenId: adminCheck.operatorOpenId,
        adminRole: adminCheck.role,
        action: input.command.kind,
        before: reactionTriggerAuditSummary(updated.before),
        after: reactionTriggerAuditSummary(updated.after)
      },
      '飞书内管理员已更新机器人表情触发配置'
    );
    return {
      ok: true,
      mutated: true,
      updatedConfigs: updated.configs,
      card: buildReactionTriggerConfigCard({
        appId: input.config.appId,
        botName,
        config: updated.after,
        isAdmin: true,
        chatId: input.chatId,
        notice
      })
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await recordReactionTriggerAudit(input.repository, {
      appId: input.config.appId,
      botName,
      operatorOpenId: adminCheck.operatorOpenId,
      adminRole: adminCheck.role,
      channel: 'lark_command',
      chatId: input.chatId,
      action: input.command.kind,
      outcome: 'rejected',
      detail: message
    });
    return {
      ok: false,
      mutated: false,
      card: buildReactionTriggerConfigCard({
        appId: input.config.appId,
        botName,
        config: currentEffective,
        isAdmin: true,
        chatId: input.chatId,
        notice: `⚠️ 修改失败：${message}`
      })
    };
  }
}

export interface HandleReactionTriggerCardActionResult {
  type: 'success' | 'warning' | 'error' | 'info';
  content: string;
  card?: Record<string, unknown>;
  updatedConfigs?: StoredLarkConfig[];
}

/**
 * 处理飞书快捷设置卡片上的按钮/表单回调（复用于 `onCardAction`）。
 * 非本功能 action 返回 `undefined`，不影响原有卡片路由。
 */
export async function handleLarkReactionTriggerCardAction(input: {
  value: unknown;
  operatorOpenId?: string;
  config: StoredLarkConfig;
  formValue?: Record<string, unknown>;
  chatId?: string;
  repository?: ConfigRepository;
  legacyAvatarConfig?: LegacyAvatarReactionConfigLike | null;
  service?: Partial<Pick<LarkCardService, 'getAppOwner' | 'getUserEmails' | 'resolveChatUsersByNames' | 'resolveChatUsersByNamesDetailed'>>;
  resolveAppOwnerOpenId?: () => Promise<string | undefined>;
  log?: { info(details: unknown, message?: string): void; warn(details: unknown, message?: string): void };
}): Promise<HandleReactionTriggerCardActionResult | undefined> {
  let parsed = input.value;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch { return undefined; }
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const payload = parsed as Record<string, unknown>;
  if (!isLarkReactionTriggerCardAction(payload.action)) return undefined;

  const action = payload.action;
  const botName = input.config.name?.trim() || input.config.appId;
  const chatId = typeof payload.chat_id === 'string' && payload.chat_id.trim()
    ? payload.chat_id.trim()
    : input.chatId;

  const adminCheck = await verifyLarkReactionTriggerAdmin({
    config: input.config,
    operatorOpenId: input.operatorOpenId,
    botSender: false,
    service: input.service,
    resolveAppOwnerOpenId: input.resolveAppOwnerOpenId,
    repository: input.repository,
    log: input.log
  });
  if (!adminCheck.ok) {
    await recordReactionTriggerAudit(input.repository, {
      appId: input.config.appId,
      botName,
      ...(input.operatorOpenId ? { operatorOpenId: input.operatorOpenId } : {}),
      channel: 'lark_card',
      ...(chatId ? { chatId } : {}),
      action,
      outcome: 'denied',
      detail: adminCheck.reason
    });
    input.log?.warn(
      {
        audit: 'lark.reaction_trigger.denied',
        channel: 'lark_card',
        appId: input.config.appId,
        chatId,
        operatorOpenId: input.operatorOpenId,
        action
      },
      '飞书卡片非管理员尝试修改表情触发配置，已拒绝'
    );
    return { type: 'warning', content: adminCheck.reason };
  }

  if (!input.repository) {
    return { type: 'error', content: '当前服务未挂载配置存储，无法保存修改' };
  }

  const migrationCompleted = Boolean(await readLarkReactionTriggerMigrationState(input.repository));
  const current = resolveEffectiveBotReactionTriggerConfig(input.config, input.legacyAvatarConfig, {
    migrationCompleted
  }).config;

  let patch: LarkBotReactionTriggerConfigInput;
  let toastText: string;
  let noticeText: string;
  try {
    if (action === 'reaction_trigger_toggle') {
      const nextEnabled = typeof payload.enabled === 'boolean' ? payload.enabled : !current.enabled;
      const nextEmojis = nextEnabled && current.emojis.length === 0 ? [DEFAULT_ON_EMOJI] : current.emojis;
      patch = { enabled: nextEnabled, emojis: nextEmojis };
      toastText = nextEnabled ? '已开启表情触发' : '已关闭表情触发';
      noticeText = nextEnabled
        ? (current.emojis.length === 0 ? `✅ 已开启表情触发（已自动添加默认表情 \`${DEFAULT_ON_EMOJI}\`）。` : '✅ 已开启表情触发。')
        : '⏸️ 已关闭表情触发。';
    } else if (action === 'reaction_trigger_reply_toggle') {
      const nextReply = typeof payload.reply_enabled === 'boolean' ? payload.reply_enabled : !current.replyEnabled;
      patch = { replyEnabled: nextReply };
      toastText = nextReply ? '已开启结果发回飞书' : '已关闭结果发回飞书';
      noticeText = nextReply ? '✅ 已开启结果静默发回飞书。' : '✅ 已关闭结果发回飞书（仅本地留存）。';
    } else if (action === 'reaction_trigger_route') {
      const routeRaw = String(payload.route ?? '').trim();
      if (routeRaw !== 'ask' && routeRaw !== 'main' && routeRaw !== 'independent') {
        return { type: 'error', content: '不支持的路由选项' };
      }
      patch = { route: routeRaw };
      toastText = `路由已切至「${formatRouteLabel(routeRaw)}」`;
      noticeText = `✅ 命中后路由已切换为「${formatRouteLabel(routeRaw)}」。`;
    } else if (action === 'reaction_trigger_emoji_toggle') {
      const rawCode = String(payload.emoji ?? '').trim();
      const [normalized] = normalizeEmojiInputsOrThrow([rawCode]);
      const exists = current.emojis.some(code => code.toLowerCase() === normalized!.toLowerCase());
      let nextEmojis: string[];
      if (exists) {
        nextEmojis = current.emojis.filter(code => code.toLowerCase() !== normalized!.toLowerCase());
        toastText = `已移除 ${normalized}`;
        noticeText = `✅ 已移除表情 ${formatEmojiDisplay(normalized!)}。`;
      } else {
        if (current.emojis.length >= MAX_LARK_REACTION_TRIGGER_EMOJIS) {
          return { type: 'warning', content: `触发表情最多配置 ${MAX_LARK_REACTION_TRIGGER_EMOJIS} 个` };
        }
        nextEmojis = [...current.emojis, normalized!];
        toastText = `已添加 ${normalized}`;
        noticeText = `✅ 已添加表情 ${formatEmojiDisplay(normalized!)}。`;
      }
      patch = { emojis: nextEmojis };
    } else if (action === 'reaction_trigger_emoji_add') {
      const rawInput = typeof input.formValue?.emoji_input === 'string' ? input.formValue.emoji_input : '';
      const tokens = splitEmojiTokens(rawInput);
      if (tokens.length === 0) {
        return { type: 'warning', content: '请先输入要添加的表情代码或 emoji' };
      }
      const additions = normalizeEmojiInputsOrThrow(tokens);
      const keys = new Set(current.emojis.map(code => code.toLowerCase()));
      const nextEmojis = [...current.emojis];
      for (const code of additions) {
        if (keys.has(code.toLowerCase())) continue;
        if (nextEmojis.length >= MAX_LARK_REACTION_TRIGGER_EMOJIS) {
          return { type: 'warning', content: `触发表情最多配置 ${MAX_LARK_REACTION_TRIGGER_EMOJIS} 个` };
        }
        keys.add(code.toLowerCase());
        nextEmojis.push(code);
      }
      patch = { emojis: nextEmojis };
      toastText = `已添加 ${additions.join(', ')}`;
      noticeText = `✅ 已更新触发表情：${nextEmojis.map(formatEmojiDisplay).join(' · ')}`;
    } else {
      patch = { emojis: [] };
      toastText = '已清空触发表情';
      noticeText = '✅ 已清空触发表情列表。';
    }

    const updated = await updateBotReactionTrigger(input.repository, input.config.appId, patch, {
      legacyAvatarConfig: input.legacyAvatarConfig,
      migrationCompleted
    });
    await recordReactionTriggerAudit(input.repository, {
      appId: input.config.appId,
      botName,
      operatorOpenId: adminCheck.operatorOpenId,
      adminRole: adminCheck.role,
      channel: 'lark_card',
      ...(chatId ? { chatId } : {}),
      action,
      outcome: 'applied',
      before: reactionTriggerAuditSummary(updated.before),
      after: reactionTriggerAuditSummary(updated.after)
    });
    input.log?.info(
      {
        audit: 'lark.reaction_trigger.updated',
        channel: 'lark_card',
        appId: input.config.appId,
        chatId,
        operatorOpenId: adminCheck.operatorOpenId,
        adminRole: adminCheck.role,
        action,
        before: reactionTriggerAuditSummary(updated.before),
        after: reactionTriggerAuditSummary(updated.after)
      },
      '飞书卡片管理员已更新机器人表情触发配置'
    );
    return {
      type: 'success',
      content: toastText,
      updatedConfigs: updated.configs,
      card: buildReactionTriggerConfigCard({
        appId: input.config.appId,
        botName,
        config: updated.after,
        isAdmin: true,
        ...(chatId ? { chatId } : {}),
        notice: noticeText
      })
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await recordReactionTriggerAudit(input.repository, {
      appId: input.config.appId,
      botName,
      operatorOpenId: adminCheck.operatorOpenId,
      adminRole: adminCheck.role,
      channel: 'lark_card',
      ...(chatId ? { chatId } : {}),
      action,
      outcome: 'rejected',
      detail: message
    });
    return { type: 'error', content: message };
  }
}
