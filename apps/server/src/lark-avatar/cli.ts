import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { formatLarkListeningDisabledCliLabel, isStartupFlagSource, resolveLarkReactionTriggerEmojis } from '@agent-dock/agent-dock-shared';
import { callDaemon, DaemonCallError, requireDaemon } from '../session-cli.js';
import {
  LarkAvatarCardError,
  parseLarkAvatarCardJson,
  validateCardIdempotencyKey,
  validateLarkAvatarCard
} from './card.js';
import {
  extractInlineImages,
  isDataUriMediaSource,
  isLarkImageKey,
  isRemoteMediaSource,
  LarkAvatarMediaError
} from './media.js';

export class LarkAvatarCliError extends Error {
  constructor(
    readonly error: Record<string, unknown> & { code: string; message: string },
    readonly json: boolean
  ) {
    super(error.message);
    this.name = 'LarkAvatarCliError';
  }
}

export interface LarkAvatarSendCliOptions {
  chat?: string;
  text?: string;
  textFile?: string;
  image?: string[];
  file?: string[];
  card?: string;
  cardFile?: string;
  stagedMessageId?: string;
  idempotencyKey?: string;
  bot?: string;
  replyTo?: string;
  inThread?: boolean;
  at?: string[];
  match?: string;
  json?: boolean;
  cwd?: string;
}

export interface LarkAvatarSendRequest {
  chat: string;
  text?: string;
  images?: string[];
  files?: string[];
  card?: Record<string, unknown>;
  stagedMessageId?: string;
  idempotencyKey?: string;
  bot?: string;
  cwd?: string;
  replyTo?: string;
  inThread?: boolean;
  at?: string[];
  match?: 'exact' | 'fuzzy';
}

export interface LarkAvatarDownloadImageCliOptions {
  chat?: string;
  message?: string;
  imageKey?: string;
  out?: string;
  json?: boolean;
  cwd?: string;
  daemonDir?: string;
}

export interface LarkAvatarDownloadImageRequest {
  chat: string;
  messageId: string;
  imageKey: string;
  out?: string;
  cwd?: string;
}

export interface LarkAvatarDiagnosticsCliOptions {
  limit?: string;
  json?: boolean;
}

export interface LarkAvatarReactionCliOptions {
  message: string;
  emoji: string;
  operator?: string;
  operatorType?: string;
  actionTime?: string;
  chat?: string;
  chatName?: string;
  sender?: string;
  content?: string;
  json?: boolean;
}

export interface LarkAvatarReactionRouteCliOptions {
  trigger: string;
  route: string;
  operator?: string;
  json?: boolean;
}

const readTextFile = (path: string): string => path === '-' ? readFileSync(0, 'utf8') : readFileSync(path, 'utf8');

const resolveCliMediaSource = (raw: string, kind: 'image' | 'file', cwd: string): string => {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error(`${kind === 'image' ? '--image' : '--file'} 不能为空`);
  if (isRemoteMediaSource(trimmed) || isDataUriMediaSource(trimmed)) return trimmed;
  if (kind === 'image' && isLarkImageKey(trimmed)) return trimmed;
  return isAbsolute(trimmed) ? trimmed : resolve(cwd, trimmed);
};

/** CLI 参数校验与请求体构造；与 daemon 调用分开，便于单测。 */
export function buildLarkAvatarSendInput(
  options: LarkAvatarSendCliOptions,
  readFile: (path: string) => string = readTextFile,
  cwd: string = options.cwd ?? process.cwd()
): LarkAvatarSendRequest {
  const chat = options.chat?.trim();
  if (!chat) throw new Error('--chat 必填：群名、oc_* chat_id 或数字 chat_id');
  if (options.match !== undefined && options.match !== 'exact' && options.match !== 'fuzzy') {
    throw new Error('--match 只能是 exact 或 fuzzy');
  }
  if (options.card !== undefined && options.cardFile !== undefined) {
    throw new LarkAvatarCardError('CARD_INCOMPATIBLE_OPTIONS', '--card 和 --card-file 只能用一个');
  }
  if (options.stagedMessageId !== undefined && !options.stagedMessageId.trim()) {
    throw new LarkAvatarCardError('CARD_INCOMPATIBLE_OPTIONS', '--staged-message-id 不能为空');
  }

  const hasCardInput = options.card !== undefined || options.cardFile !== undefined;
  const stagedMessageId = options.stagedMessageId?.trim() || undefined;
  const isCardMode = hasCardInput || Boolean(stagedMessageId);
  const at = [...new Set((options.at ?? []).map(item => item.trim()).filter(Boolean))];

  if (isCardMode) {
    if (
      options.text !== undefined
      || options.textFile !== undefined
      || (options.image?.length ?? 0) > 0
      || (options.file?.length ?? 0) > 0
    ) {
      throw new LarkAvatarCardError(
        'CARD_INCOMPATIBLE_OPTIONS',
        '交互卡片发送不能与 --text、--text-file、--image 或 --file 同时使用',
        { hint: '请单独发送交互卡片，或把文字和图片放进卡片 JSON 元素中。' }
      );
    }
    if (at.length > 0) {
      throw new LarkAvatarCardError(
        'CARD_INCOMPATIBLE_OPTIONS',
        '交互卡片转发不支持 --at 参数',
        { hint: '如需在卡片内 @ 成员，请在卡片 JSON 中使用 <at id="ou_xxx"></at>。' }
      );
    }
    const replyTo = options.replyTo?.trim();
    if (replyTo && options.inThread !== true) {
      throw new LarkAvatarCardError(
        'CARD_QUOTE_REPLY_UNSUPPORTED',
        '交互卡片转发不支持引用回复（--reply-to 默认按引用回复）',
        { hint: '如需转发到已有话题内请同时传 --in-thread；否则请移除 --reply-to 直接发送到目标会话。' }
      );
    }
    if (!replyTo && options.inThread === true) {
      throw new Error('--in-thread 需要同时提供 --reply-to 指定目标话题');
    }

    let card: Record<string, unknown> | undefined;
    if (hasCardInput) {
      const rawCard = options.cardFile !== undefined ? readFile(options.cardFile) : options.card!;
      const parsed = parseLarkAvatarCardJson(rawCard);
      card = validateLarkAvatarCard(parsed).card;
    }
    const idempotencyKey = options.idempotencyKey !== undefined
      ? validateCardIdempotencyKey(options.idempotencyKey)
      : undefined;
    const bot = options.bot?.trim() || undefined;

    return {
      chat,
      ...(card ? { card } : {}),
      ...(stagedMessageId ? { stagedMessageId } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...(bot ? { bot } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(options.inThread === true ? { inThread: true } : {}),
      ...(options.match ? { match: options.match } : {})
    };
  }

  if (options.bot?.trim() || options.idempotencyKey?.trim()) {
    throw new LarkAvatarCardError(
      'CARD_INCOMPATIBLE_OPTIONS',
      '--bot 与 --idempotency-key 仅支持在发送交互卡片（--card / --card-file / --staged-message-id）时使用'
    );
  }
  if (options.text !== undefined && options.textFile !== undefined) {
    throw new Error('--text 和 --text-file 只能用一个');
  }

  const text = options.textFile !== undefined ? readFile(options.textFile) : options.text;
  const images = (options.image ?? []).map(item => resolveCliMediaSource(item, 'image', cwd));
  const files = (options.file ?? []).map(item => resolveCliMediaSource(item, 'file', cwd));
  const inline = text !== undefined ? extractInlineImages(text) : { text: '', images: [] };
  const hasText = Boolean(inline.text.trim());
  const hasMedia = images.length > 0 || files.length > 0 || inline.images.length > 0;

  if (!hasText && !hasMedia) {
    throw new Error('消息正文不能为空：请用 --text <text>、--text-file <file>、--image <source>、--file <source>、--card <json> 或 --card-file <file>');
  }

  if (at.length > 0 && !hasText) {
    throw new Error('--at 需要同时提供包含 @姓名 的消息正文');
  }

  return {
    chat,
    ...(text !== undefined && text.trim() ? { text } : {}),
    ...(images.length ? { images } : {}),
    ...(files.length ? { files } : {}),
    ...(inline.images.length ? { cwd } : {}),
    ...(options.replyTo?.trim() ? { replyTo: options.replyTo.trim() } : {}),
    ...(options.inThread === true ? { inThread: true } : {}),
    ...(at.length ? { at } : {}),
    ...(options.match ? { match: options.match } : {})
  };
}

export function formatLarkAvatarSendResult(result: Record<string, unknown>): string {
  const card = result.card && typeof result.card === 'object' && !Array.isArray(result.card)
    ? result.card as Record<string, unknown>
    : undefined;
  const mentions = Array.isArray(result.mentions)
    ? result.mentions.map(mention => {
        const item = mention as Record<string, unknown>;
        return `@${String(item.name ?? item.userId ?? '')}（${String(item.userId ?? '')}）`;
      })
    : [];
  const attachments = Array.isArray(result.attachments)
    ? result.attachments.map(attachment => {
        const item = attachment as Record<string, unknown>;
        const kindLabel = item.kind === 'file' ? '文件' : '图片';
        const name = item.fileName ? ` ${String(item.fileName)}` : '';
        const key = String(item.key ?? item.imageKey ?? item.fileKey ?? '');
        const msg = String(item.messageId ?? '');
        return `${kindLabel}${name}（key=${key}${msg ? `，msg=${msg}` : ''}）`;
      })
    : [];
  const cardLines: string[] = [];
  if (card) {
    const stagedId = String(card.stagedMessageId ?? result.stagedMessageId ?? '');
    const flags = [
      card.idempotentReplay === true ? '幂等重放' : card.reusedStaged === true ? '复用已暂存' : '',
      card.botName ? `桥接机器人=${String(card.botName)}` : ''
    ].filter(Boolean);
    if (stagedId) {
      cardLines.push(`卡片暂存：${stagedId}${flags.length ? `（${flags.join('，')}）` : ''}`);
    }
    if (card.hasInteractiveCallbacks === true) {
      cardLines.push('提示：卡片含交互回调/表单组件，按钮回调仍需由原机器人服务端处理；URL 跳转按钮开箱即用。');
    }
  }
  return [
    `已发送 ${String(result.messageId ?? '')}`,
    `群：${String(result.chatId ?? '')}`,
    ...(result.rootId !== null && result.rootId !== undefined ? [`${card ? '话题' : '回复'}：${String(result.rootId)}`] : []),
    ...(mentions.length ? [`提及：${mentions.join('、')}`] : []),
    ...(attachments.length ? [`附件：${attachments.join('、')}`] : []),
    ...cardLines
  ].join('\n') + '\n';
}

const MEDIA_SEND_DAEMON_TIMEOUT_MS = 180_000;
const MEDIA_DOWNLOAD_DAEMON_TIMEOUT_MS = 60_000;
const CARD_SEND_DAEMON_TIMEOUT_MS = 60_000;

const toStructuredSendError = (error: unknown): Record<string, unknown> & { code: string; message: string } => {
  if (error instanceof DaemonCallError) {
    return {
      ...(error.errorBody ?? {}),
      code: error.code ?? `HTTP_${error.statusCode}`,
      message: error.message
    };
  }
  if (error instanceof LarkAvatarMediaError || error instanceof LarkAvatarCardError) {
    return {
      ...error.toJSON(),
      message: error.hint && error.hint !== error.message ? `${error.message}（${error.hint}）` : error.message
    };
  }
  return {
    code: 'INVALID_INPUT',
    message: error instanceof Error ? error.message : String(error)
  };
};

export async function runLarkAvatarSend(options: LarkAvatarSendCliOptions): Promise<string> {
  try {
    const body = buildLarkAvatarSendInput(options);
    const hasMedia = Boolean(body.images?.length || body.files?.length || body.cwd);
    const isCard = body.card !== undefined || Boolean(body.stagedMessageId);
    const result = await callDaemon<Record<string, unknown>>(
      requireDaemon(),
      '/api/lark-avatar/send',
      'POST',
      body,
      hasMedia
        ? { timeoutMs: MEDIA_SEND_DAEMON_TIMEOUT_MS }
        : isCard
          ? { timeoutMs: CARD_SEND_DAEMON_TIMEOUT_MS }
          : {}
    );
    return options.json ? `${JSON.stringify(result, null, 2)}\n` : formatLarkAvatarSendResult(result);
  } catch (error) {
    const structured = toStructuredSendError(error);
    if (options.json) {
      throw new LarkAvatarCliError(structured, true);
    }
    throw new LarkAvatarCliError(
      { ...structured, message: `[${structured.code}] ${structured.message}` },
      false
    );
  }
}

export function buildLarkAvatarDownloadImageInput(
  options: LarkAvatarDownloadImageCliOptions,
  cwd: string = options.cwd ?? process.cwd()
): LarkAvatarDownloadImageRequest {
  const chat = options.chat?.trim();
  if (!chat) throw new Error('--chat 必填：群名、oc_* chat_id 或数字 chat_id');
  const messageId = options.message?.trim();
  if (!messageId) throw new Error('--message 必填：图片所在消息的 messageId');
  const imageKey = options.imageKey?.trim();
  if (!imageKey) throw new Error('--image-key 必填：飞书图片资源 key（如 img_v3_...）');
  if (imageKey.includes('..') || imageKey.includes('/') || imageKey.includes('\\')) {
    throw new Error(`--image-key 格式无效：${imageKey}`);
  }
  let out: string | undefined;
  if (options.out !== undefined) {
    const trimmedOut = options.out.trim();
    if (!trimmedOut || trimmedOut.includes('\0')) {
      throw new Error('--out 不能为空或包含非法字符');
    }
    out = isAbsolute(trimmedOut) ? trimmedOut : resolve(cwd, trimmedOut);
  }
  return {
    chat,
    messageId,
    imageKey,
    ...(out ? { out } : {}),
    cwd
  };
}

export function formatLarkAvatarDownloadImageResult(result: Record<string, unknown>): string {
  const lines = [
    `已下载图片到本地：${String(result.path ?? '')}`,
    `chatId=${String(result.chatId ?? '')}  messageId=${String(result.messageId ?? '')}  imageKey=${String(result.imageKey ?? '')}`
  ];
  const meta = [
    result.contentType ? `类型=${String(result.contentType)}` : '',
    typeof result.size === 'number' ? `大小=${result.size} B` : ''
  ].filter(Boolean);
  if (meta.length) lines.push(meta.join('  '));
  return `${lines.join('\n')}\n`;
}

export async function runLarkAvatarDownloadImage(
  options: LarkAvatarDownloadImageCliOptions,
  deps: {
    requireDaemon?: typeof requireDaemon;
    callDaemon?: typeof callDaemon;
  } = {}
): Promise<string> {
  try {
    const body = buildLarkAvatarDownloadImageInput(options);
    const getDaemon = deps.requireDaemon ?? requireDaemon;
    const invokeDaemon = deps.callDaemon ?? callDaemon;
    const result = await invokeDaemon<Record<string, unknown>>(
      getDaemon(options.daemonDir),
      '/api/lark-avatar/download-image',
      'POST',
      body,
      { timeoutMs: MEDIA_DOWNLOAD_DAEMON_TIMEOUT_MS }
    );
    return options.json ? `${JSON.stringify(result, null, 2)}\n` : formatLarkAvatarDownloadImageResult(result);
  } catch (error) {
    const structured = toStructuredSendError(error);
    if (options.json) {
      throw new LarkAvatarCliError(structured, true);
    }
    throw new LarkAvatarCliError(
      { ...structured, message: `[${structured.code}] ${structured.message}` },
      false
    );
  }
}

export function reactionDiagnosticsLimit(value: string | undefined): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.min(100, Math.max(1, Math.floor(parsed))) : 10;
}

export function buildLarkAvatarReactionInput(options: LarkAvatarReactionCliOptions): Record<string, unknown> {
  const messageId = options.message?.trim();
  const emojiType = options.emoji?.trim();
  if (!messageId) throw new Error('--message 必填：被反应消息的 om_* message_id');
  if (!emojiType) throw new Error('--emoji 必填：飞书 emoji_type，例如 THUMBSUP');
  if (options.operatorType && !['user', 'bot', 'app'].includes(options.operatorType)) {
    throw new Error('--operator-type 只能是 user、bot 或 app');
  }
  return {
    messageId,
    emojiType,
    ...(options.operator?.trim() ? { operatorId: options.operator.trim() } : {}),
    ...(options.operatorType ? { operatorType: options.operatorType } : {}),
    ...(options.actionTime?.trim() ? { actionTime: options.actionTime.trim() } : {}),
    ...(options.chat?.trim() ? { chatId: options.chat.trim() } : {}),
    ...(options.chatName?.trim() ? { chatName: options.chatName.trim() } : {}),
    ...(options.sender?.trim() ? { senderName: options.sender.trim() } : {}),
    ...(options.content?.trim() ? { content: options.content.trim() } : {})
  };
}

const formatDiagnosticsEvent = (value: unknown): string => {
  if (!value || typeof value !== 'object') return '还没有收到 reaction 事件。';
  const event = value as Record<string, unknown>;
  const who = [event.operatorType, event.operatorId].filter(Boolean).join('/');
  const bot = event.botName ? ` [${String(event.botName)}]` : event.appId ? ` [${String(event.appId)}]` : '';
  const target = [event.sessionId ? `session=${String(event.sessionId)}` : '', event.taskId ? `task=${String(event.taskId)}` : ''].filter(Boolean).join(' ');
  const lines = [
    `${String(event.at ?? '')}  ${String(event.emojiType ?? '')}  ${who || 'unknown'}${bot}`,
    `  ${String(event.outcome ?? '')}${event.detail ? `：${String(event.detail)}` : ''}${target ? `  ${target}` : ''}`
  ];
  const attempts = Array.isArray(event.appAttempts) ? event.appAttempts as Array<Record<string, unknown>> : [];
  if (attempts.length > 1) {
    for (const attempt of attempts) {
      const label = attempt.botName ? `${String(attempt.botName)} (${String(attempt.appId ?? '')})` : String(attempt.appId ?? '');
      lines.push(`    · ${label} → ${String(attempt.outcome ?? '')}${attempt.detail ? `（${String(attempt.detail)}）` : ''}`);
    }
  }
  return lines.join('\n');
};

export function formatLarkAvatarDiagnostics(result: Record<string, unknown>): string {
  const triggers = Array.isArray(result.triggers) ? result.triggers as Array<Record<string, unknown>> : [];
  const source = result.source && typeof result.source === 'object' ? result.source as Record<string, unknown> : undefined;
  const lines: string[] = [];
  if (source) {
    const bound = Array.isArray(source.boundBotAppIds) ? source.boundBotAppIds.map(String) : [];
    const bots = Array.isArray(source.bots) ? source.bots as Array<Record<string, unknown>> : [];
    const uncovered = Array.isArray(source.uncoveredListenChats) ? source.uncoveredListenChats as Array<Record<string, unknown>> : [];
    lines.push(
      `事件通道：绑定=${bound.length ? bound.join(', ') : '自动（全部已启用机器人）'}  状态=${String(source.bindingState ?? (source.listenerActive ? 'active' : 'inactive'))}`
    );
    for (const bot of bots) {
      const tag = bot.bound ? '[已绑定]' : '[未绑定]';
      const status = bot.activeListening ? '监听中' : bot.listening ? '连接中/离线' : '未监听';
      const chats = typeof bot.chatCount === 'number' ? ` · 已入群 ${bot.chatCount} 个` : bot.chatListError ? ` · 群列表拉取受限` : '';
      lines.push(`  - ${tag} ${String(bot.name ?? bot.appId ?? '')} (${String(bot.appId ?? '')}) ${status}${bot.reactionResponseEnabled === false ? ' · 表情回应已关' : ''}${chats}`);
    }
    if (uncovered.length > 0) {
      lines.push(`  ⚠️ 监听白名单中有 ${uncovered.length} 个群未加入所选机器人：${uncovered.map(c => String(c.name || c.chatId || '')).join('、')}`);
    }
    lines.push('');
  }
  lines.push('最近一次表情事件：', formatDiagnosticsEvent(result.lastEvent), '', `最近 ${triggers.length} 条触发账本：`);
  if (!triggers.length) lines.push('- 暂无记录');
  for (const trigger of triggers) {
    lines.push(`- ${String(trigger.createdAt ?? '')} [${String(trigger.key ?? '')}] ${String(trigger.emoji ?? '')} ${String(trigger.state ?? '')}`
      + `${trigger.reason ? `（${String(trigger.reason)}）` : ''}${trigger.taskId ? ` task=${String(trigger.taskId)}` : ''}`);
  }
  if (!result.lastEvent) {
    lines.push('', '如果已经在飞书加过表情：确认已绑定的本机机器人已在目标群聊中、应用已订阅 im.message.reaction.created_v1、且替身监听未暂停。');
  }
  return `${lines.join('\n')}\n`;
}

export async function runLarkAvatarDiagnostics(options: LarkAvatarDiagnosticsCliOptions): Promise<string> {
  const limit = reactionDiagnosticsLimit(options.limit);
  const result = await callDaemon<Record<string, unknown>>(
    requireDaemon(),
    `/api/lark-avatar/reaction-diagnostics?limit=${limit}`,
    'GET'
  );
  return options.json ? `${JSON.stringify(result, null, 2)}\n` : formatLarkAvatarDiagnostics(result);
}

export async function runLarkAvatarReaction(options: LarkAvatarReactionCliOptions): Promise<string> {
  const body = buildLarkAvatarReactionInput(options);
  const result = await callDaemon<Record<string, unknown>>(requireDaemon(), '/api/lark-avatar/reaction-test', 'POST', body);
  if (options.json) return `${JSON.stringify(result, null, 2)}\n`;
  const parts = [
    `表情事件已注入：action=${String(result.action ?? '')}`
      + `${result.reason ? ` reason=${String(result.reason)}` : ''}`
      + `${result.sessionId ? ` session=${String(result.sessionId)}` : ''}`
      + `${result.taskId ? ` task=${String(result.taskId)}` : ''}`,
    formatDiagnosticsEvent((result.diagnostics as Record<string, unknown> | undefined)?.lastEvent)
  ];
  return `${parts.join('\n')}\n`;
}

export async function runLarkAvatarReactionRoute(options: LarkAvatarReactionRouteCliOptions): Promise<string> {
  if (!options.trigger?.trim()) throw new Error('--trigger 必填：reaction 账本 key');
  if (options.route !== 'main' && options.route !== 'independent') {
    throw new Error('--route 只能是 main 或 independent');
  }
  const result = await callDaemon<Record<string, unknown>>(requireDaemon(), '/api/lark-avatar/reaction-route-test', 'POST', {
    triggerId: options.trigger.trim(),
    route: options.route,
    ...(options.operator?.trim() ? { operatorId: options.operator.trim() } : {})
  });
  if (options.json) return `${JSON.stringify(result, null, 2)}\n`;
  return `${String(result.type ?? '')}：${String(result.content ?? '')}\n`;
}

// ---- AI 飞书替身平台化 CLI：状态、三档回复策略、保留上限/清理、监听、收件箱、草稿 ----

export interface LarkAvatarCommonCliOptions {
  json?: boolean;
  daemonDir?: string;
}

export interface LarkAvatarConfigSetCliOptions extends LarkAvatarCommonCliOptions {
  region?: string;
  replyForward?: string;
  replyMode?: string;
  replyInTopic?: boolean;
  noReplyInTopic?: boolean;
  inboxMax?: string;
  cleanupWarn?: string;
  triggerPrefix?: string;
  contextMessages?: string;
  contextScope?: string;
  emojiReactions?: boolean;
  noEmojiReactions?: boolean;
  ackReactionEmoji?: string;
  messageRoute?: string;
  reactionTrigger?: string;
  reactionEmoji?: string | string[];
  reactionRoute?: string;
  reactionIgnoreBots?: boolean;
  noReactionIgnoreBots?: boolean;
  reactionBots?: string;
  reactionTargetScope?: string;
  reactionDirected?: boolean;
  noReactionDirected?: boolean;
  reactionMultiBot?: string;
  reactionSessionScope?: string;
  replySignature?: string;
  agentTimeout?: string;
  agent?: string;
  model?: string;
  reasoningEffort?: string;
  workspace?: string;
  listenChats?: string;
}

export interface LarkAvatarInboxListCliOptions extends LarkAvatarCommonCliOptions {
  state?: string;
  tier?: string;
  limit?: string;
}

export interface LarkAvatarInboxCleanupCliOptions extends LarkAvatarCommonCliOptions {
  keepLatest?: string;
  all?: boolean;
}

export interface LarkAvatarDraftListCliOptions extends LarkAvatarCommonCliOptions {
  state?: string;
}

export interface LarkAvatarDraftWriteCliOptions extends LarkAvatarCommonCliOptions {
  target?: string;
  text?: string;
  textFile?: string;
  item?: string;
  threadKey?: string;
  replyRoot?: string;
}

const REPLY_FORWARD_LABELS: Record<string, string> = {
  all: 'all（转发所有 AgentText）',
  final_only: 'final_only（仅转发最终回复）',
  none: 'none（不在飞书回复，仅本地留存）'
};

function parseNonNegInt(raw: string, flag: string): number {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`${flag} 必须是非负整数`);
  return n;
}

export function formatLarkAvatarStatus(status: Record<string, unknown>): string {
  const account = status.account as Record<string, unknown> | undefined;
  const retention = status.retention as Record<string, unknown> | undefined;
  const disabledSource = isStartupFlagSource(status.listeningDisabledSource) ? status.listeningDisabledSource : undefined;
  const liveLabel = status.listeningDisabled === true && status.live !== true && status.connected !== true
    ? formatLarkListeningDisabledCliLabel(disabledSource)
    : status.connected === true
      ? '在线'
      : status.state === 'expired' || status.connectionState === 'expired'
        ? '会话已失效'
        : status.listening === false
          ? '已暂停'
          : status.connectionState === 'reconnecting' || status.connectionState === 'connecting' || status.state === 'connecting'
            ? '重连中'
            : '未建立';
  const syncLabel = status.syncLoopActive === true ? '运行中' : '未启动';
  const lines = [
    `连接状态：${String(status.state ?? 'disconnected')}${account?.name ? `（${String(account.name)}）` : ''} · 实时长连接：${liveLabel} · 定时补收：${syncLabel}`,
    `监听中：${status.listening ? '是' : '否'}${status.lastError ? ` · 最近错误：${String(status.lastError)}` : ''}`,
    ...(retention ? [
      `消息记录：当前 ${String(retention.inboxCount ?? 0)} 条 · 上限 ${Number(retention.inboxMaxItems ?? 60) === 0 ? '不限制' : `${String(retention.inboxMaxItems)} 条`} · 清理提醒阈值 ${Number(retention.inboxCleanupWarnThreshold ?? 200) === 0 ? '关闭' : `${String(retention.inboxCleanupWarnThreshold)} 条`}${retention.shouldWarnCleanup ? ' [建议清理]' : ''}`
    ] : [])
  ];
  return `${lines.join('\n')}\n`;
}

export async function runLarkAvatarStatus(options: LarkAvatarCommonCliOptions = {}): Promise<string> {
  const status = await callDaemon<Record<string, unknown>>(requireDaemon(options.daemonDir), '/api/lark-avatar/status', 'GET');
  if (options.json) return `${JSON.stringify({ ok: true, ...status }, null, 2)}\n`;
  return formatLarkAvatarStatus(status);
}

export function parseReactionEmojiCliOption(input: string | string[]): string[] {
  const rawItems = Array.isArray(input) ? input : [input];
  const emojis: string[] = [];
  for (const item of rawItems) {
    for (const part of item.split(/[,，]/)) {
      const trimmed = part.trim();
      if (trimmed) emojis.push(trimmed);
    }
  }
  return emojis;
}

export function formatLarkAvatarConfigSummary(record: Record<string, unknown> | null): string {
  if (!record) return '尚未配置 AI 飞书替身。\n';
  const cfg = (record.config ?? {}) as Record<string, unknown>;
  const reactionEmojis = resolveLarkReactionTriggerEmojis({
    reactionTriggerEmojis: cfg.reactionTriggerEmojis,
    reactionTriggerEmoji: cfg.reactionTriggerEmoji
  });
  const emojiSummary = reactionEmojis.length ? reactionEmojis.join(', ') : '未设置';
  const lines = [
    `区域：${String(cfg.region ?? 'feishu')}  状态：${String(record.state ?? 'disconnected')}  监听：${cfg.listening ? '开启' : '暂停'}`,
    `回复转发策略：${REPLY_FORWARD_LABELS[String(cfg.replyForwardMode ?? 'final_only')] ?? String(cfg.replyForwardMode)}`,
    `回复方式：${String(cfg.replyMode ?? 'quote')}  话题内回复：${cfg.replyInTopic ? '开' : '关'}  触发前缀：${String(cfg.triggerPrefix ?? '/ai')}`,
    `消息路由：${cfg.messageRoute === 'main' ? '主会话' : '独立替身会话'}`,
    `上下文：最近 ${String(cfg.contextMessages ?? 12)} 条（范围=${String(cfg.contextScope ?? 'anchor')}）`,
    `记录保留：上限 ${Number(cfg.inboxMaxItems ?? 60) === 0 ? '不限制' : `${String(cfg.inboxMaxItems)} 条`} · 提醒阈值 ${Number(cfg.inboxCleanupWarnThreshold ?? 200) === 0 ? '关闭' : `${String(cfg.inboxCleanupWarnThreshold)} 条`}`,
    `已读确认表情：${cfg.emojiReactions ? `开启（${String(cfg.ackReactionEmoji || 'OnIt')}）` : `关闭（${String(cfg.ackReactionEmoji || 'OnIt')}）`}`,
    `表情触发：${cfg.reactionTriggerEnabled ? `开启（emoji=${emojiSummary} · 路由=${String(cfg.reactionTriggerRoute ?? 'main')} · 复用=${String(cfg.reactionSessionScope ?? 'chat')} · 绑定Bot=${Array.isArray(cfg.reactionTriggerBotAppIds) && cfg.reactionTriggerBotAppIds.length ? cfg.reactionTriggerBotAppIds.join(',') : '自动全部'} · 范围=${String(cfg.reactionTriggerTargetScope ?? 'all_messages')} · 隐式定向=${cfg.reactionTriggerDirected === false ? '关' : '开'} · 多机仲裁=${String(cfg.reactionTriggerMultiBotMode ?? 'ask')}）` : '关闭'}`,
    `执行器：Agent=${String(cfg.agentId || '默认')}  Model=${String(cfg.model || '默认')}  Workspace=${String(cfg.workspace || '默认')}`,
    ...(Array.isArray(cfg.wakeCommands) && cfg.wakeCommands.length > 0
      ? [
          `唤醒指令：${(cfg.wakeCommands as Array<Record<string, unknown>>)
            .map(cmd => {
              const display = typeof cmd.label === 'string' && cmd.label.trim()
                ? cmd.label.trim()
                : cmd.kind === 'mention'
                  ? '@我'
                  : String(cmd.token ?? cmd.id ?? '');
              const status = cmd.enabled === false ? '停用' : '启用';
              return `${display}(${status})`;
            })
            .join(' · ')}`
        ]
      : [])
  ];
  return `${lines.join('\n')}\n`;
}

export async function runLarkAvatarConfigShow(options: LarkAvatarCommonCliOptions = {}): Promise<string> {
  const record = await callDaemon<Record<string, unknown> | null>(requireDaemon(options.daemonDir), '/api/lark-avatar/config', 'GET');
  if (options.json) return `${JSON.stringify({ ok: true, state: record }, null, 2)}\n`;
  return formatLarkAvatarConfigSummary(record);
}

export async function runLarkAvatarConfigSet(options: LarkAvatarConfigSetCliOptions = {}): Promise<string> {
  const patch: Record<string, unknown> = {};
  if (options.region !== undefined) {
    if (options.region !== 'feishu' && options.region !== 'lark') throw new Error('--region 必须是 feishu 或 lark');
    patch.region = options.region;
  }
  if (options.replyForward !== undefined) {
    if (!['all', 'final_only', 'none'].includes(options.replyForward)) throw new Error('--reply-forward 必须是 all / final_only / none');
    patch.replyForwardMode = options.replyForward;
  }
  if (options.replyMode !== undefined) {
    if (!['direct', 'quote', 'thread'].includes(options.replyMode)) throw new Error('--reply-mode 必须是 direct / quote / thread');
    patch.replyMode = options.replyMode;
  }
  if (options.replyInTopic) patch.replyInTopic = true;
  if (options.noReplyInTopic) patch.replyInTopic = false;
  if (options.inboxMax !== undefined) patch.inboxMaxItems = parseNonNegInt(options.inboxMax, '--inbox-max');
  if (options.cleanupWarn !== undefined) patch.inboxCleanupWarnThreshold = parseNonNegInt(options.cleanupWarn, '--cleanup-warn');
  if (options.triggerPrefix !== undefined) patch.triggerPrefix = options.triggerPrefix;
  if (options.contextMessages !== undefined) patch.contextMessages = parseNonNegInt(options.contextMessages, '--context-messages');
  if (options.contextScope !== undefined) {
    if (options.contextScope !== 'anchor' && options.contextScope !== 'chat') throw new Error('--context-scope 必须是 anchor 或 chat');
    patch.contextScope = options.contextScope;
  }
  if (options.emojiReactions) patch.emojiReactions = true;
  if (options.noEmojiReactions) patch.emojiReactions = false;
  if (options.ackReactionEmoji !== undefined) patch.ackReactionEmoji = options.ackReactionEmoji.trim();
  if (options.messageRoute !== undefined) {
    if (options.messageRoute !== 'avatar' && options.messageRoute !== 'main') throw new Error('--message-route 必须是 avatar 或 main');
    patch.messageRoute = options.messageRoute;
  }
  if (options.reactionTrigger !== undefined) {
    const v = options.reactionTrigger.trim().toLowerCase();
    if (v !== 'on' && v !== 'off' && v !== 'true' && v !== 'false') throw new Error('--reaction-trigger 必须是 on 或 off');
    patch.reactionTriggerEnabled = v === 'on' || v === 'true';
  }
  if (options.reactionEmoji !== undefined) {
    const emojis = parseReactionEmojiCliOption(options.reactionEmoji);
    patch.reactionTriggerEmojis = emojis;
    patch.reactionTriggerEmoji = emojis[0] ?? '';
  }
  if (options.reactionRoute !== undefined) {
    if (!['main', 'independent', 'ask'].includes(options.reactionRoute)) throw new Error('--reaction-route 必须是 main / independent / ask');
    patch.reactionTriggerRoute = options.reactionRoute;
  }
  if (options.reactionIgnoreBots) patch.reactionTriggerIgnoreBots = true;
  if (options.noReactionIgnoreBots) patch.reactionTriggerIgnoreBots = false;
  if (options.reactionBots !== undefined) {
    const raw = options.reactionBots.trim();
    patch.reactionTriggerBotAppIds = !raw || raw === 'auto' || raw === 'all' || raw === 'none'
      ? []
      : raw.split(',').map(s => s.trim()).filter(Boolean);
  }
  if (options.reactionTargetScope !== undefined) {
    if (options.reactionTargetScope !== 'all_messages' && options.reactionTargetScope !== 'own_bot_messages') {
      throw new Error('--reaction-target-scope 必须是 all_messages 或 own_bot_messages');
    }
    patch.reactionTriggerTargetScope = options.reactionTargetScope;
  }
  if (options.reactionDirected) patch.reactionTriggerDirected = true;
  if (options.noReactionDirected) patch.reactionTriggerDirected = false;
  if (options.reactionMultiBot !== undefined) {
    if (options.reactionMultiBot !== 'ask' && options.reactionMultiBot !== 'first') {
      throw new Error('--reaction-multi-bot 必须是 ask 或 first');
    }
    patch.reactionTriggerMultiBotMode = options.reactionMultiBot;
  }
  if (options.reactionSessionScope !== undefined) {
    if (!['chat', 'thread', 'message'].includes(options.reactionSessionScope)) {
      throw new Error('--reaction-session-scope 必须是 chat / thread / message');
    }
    patch.reactionSessionScope = options.reactionSessionScope;
  }
  if (options.replySignature !== undefined) patch.replySignature = options.replySignature;
  if (options.agentTimeout !== undefined) patch.agentTimeoutSeconds = parseNonNegInt(options.agentTimeout, '--agent-timeout');
  if (options.agent !== undefined) patch.agentId = options.agent.trim();
  if (options.model !== undefined) patch.model = options.model.trim();
  if (options.reasoningEffort !== undefined) patch.reasoningEffort = options.reasoningEffort.trim();
  if (options.workspace !== undefined) patch.workspace = options.workspace.trim();
  if (options.listenChats !== undefined) {
    patch.listenChats = options.listenChats.split(',').map(s => s.trim()).filter(Boolean);
  }
  if (!Object.keys(patch).length) throw new Error('请至少提供一个配置修改项，可用 --help 查看参数');

  const saved = await callDaemon<Record<string, unknown>>(requireDaemon(options.daemonDir), '/api/lark-avatar/config', 'PUT', patch);
  if (options.json) return `${JSON.stringify({ ok: true, state: saved }, null, 2)}\n`;
  return `已保存 AI 飞书替身配置。\n`;
}

export async function runLarkAvatarListen(enabled: boolean, options: LarkAvatarCommonCliOptions = {}): Promise<string> {
  const result = await callDaemon<Record<string, unknown>>(requireDaemon(options.daemonDir), '/api/lark-avatar/listening', 'PUT', { enabled });
  if (options.json) return `${JSON.stringify({ ok: true, ...result }, null, 2)}\n`;
  return enabled ? '已开启 AI 飞书替身监听。\n' : '已暂停 AI 飞书替身监听。\n';
}

export async function runLarkAvatarChats(options: LarkAvatarCommonCliOptions = {}): Promise<string> {
  const chats = await callDaemon<Array<Record<string, unknown>>>(requireDaemon(options.daemonDir), '/api/lark-avatar/chats', 'GET');
  if (options.json) return `${JSON.stringify({ ok: true, chats }, null, 2)}\n`;
  if (!chats.length) return '暂无可用飞书会话。\n';
  return chats.map(c => `${String(c.id ?? '')}  [${String(c.type ?? 'unknown')}]  ${String(c.name ?? '')}`).join('\n') + '\n';
}

export async function runLarkAvatarPoll(options: LarkAvatarCommonCliOptions = {}): Promise<string> {
  const result = await callDaemon<Record<string, unknown>>(requireDaemon(options.daemonDir), '/api/lark-avatar/poll', 'POST', {});
  if (options.json) return `${JSON.stringify({ ok: true, ...result }, null, 2)}\n`;
  return `已触发补拉：${JSON.stringify(result)}\n`;
}

export async function runLarkAvatarInboxList(options: LarkAvatarInboxListCliOptions = {}): Promise<string> {
  const params = new URLSearchParams();
  if (options.state?.trim()) params.set('state', options.state.trim());
  if (options.tier?.trim()) params.set('tier', options.tier.trim());
  if (options.limit?.trim()) params.set('limit', options.limit.trim());
  const qs = params.toString() ? `?${params.toString()}` : '';
  const items = await callDaemon<Array<Record<string, unknown>>>(requireDaemon(options.daemonDir), `/api/lark-avatar/inbox${qs}`, 'GET');
  if (options.json) return `${JSON.stringify({ ok: true, items }, null, 2)}\n`;
  if (!items.length) return '收件箱暂无消息记录。\n';
  return items.map(item =>
    `${String(item.id ?? '')}  [${String(item.tier ?? '')}/${String(item.state ?? '')}]  ${String(item.chatName ?? item.chatId ?? '')}  ${String(item.senderName ?? '')}: ${String(item.title ?? '')}`
  ).join('\n') + '\n';
}

export async function runLarkAvatarInboxCleanup(options: LarkAvatarInboxCleanupCliOptions = {}): Promise<string> {
  const body = options.all
    ? { keepLatest: 0 }
    : options.keepLatest !== undefined
      ? { keepLatest: parseNonNegInt(options.keepLatest, '--keep-latest') }
      : {};
  const result = await callDaemon<{ deleted: number; remaining: number; keepLatest: number }>(
    requireDaemon(options.daemonDir),
    '/api/lark-avatar/inbox/cleanup',
    'POST',
    body
  );
  if (options.json) return `${JSON.stringify({ ok: true, ...result }, null, 2)}\n`;
  return `已清理 ${result.deleted} 条记录，剩余 ${result.remaining} 条。\n`;
}

export async function runLarkAvatarDraftList(options: LarkAvatarDraftListCliOptions = {}): Promise<string> {
  const qs = options.state?.trim() ? `?state=${encodeURIComponent(options.state.trim())}` : '';
  const drafts = await callDaemon<Array<Record<string, unknown>>>(requireDaemon(options.daemonDir), `/api/lark-avatar/drafts${qs}`, 'GET');
  if (options.json) return `${JSON.stringify({ ok: true, drafts }, null, 2)}\n`;
  if (!drafts.length) return '暂无替身草稿。\n';
  return drafts.map(d => `${String(d.id ?? '')}  [${String(d.state ?? '')}]  ${String(d.target ?? '')}  ${String(d.body ?? '').slice(0, 60)}`).join('\n') + '\n';
}

export async function runLarkAvatarDraftCreate(options: LarkAvatarDraftWriteCliOptions = {}): Promise<string> {
  const target = options.target?.trim();
  if (!target) throw new Error('--target 必填');
  const bodyText = options.textFile !== undefined ? readTextFile(options.textFile) : options.text;
  if (!bodyText?.trim()) throw new Error('草稿正文不能为空，请传 --text 或 --text-file');
  const draft = await callDaemon<Record<string, unknown>>(requireDaemon(options.daemonDir), '/api/lark-avatar/drafts', 'POST', {
    target,
    body: bodyText,
    ...(options.item ? { itemId: options.item } : {}),
    ...(options.threadKey ? { threadKey: options.threadKey } : {}),
    ...(options.replyRoot ? { replyRootId: options.replyRoot } : {})
  });
  if (options.json) return `${JSON.stringify({ ok: true, draft }, null, 2)}\n`;
  return `已创建草稿 ${String(draft.id ?? '')}。\n`;
}

export async function runLarkAvatarDraftUpdate(id: string, options: LarkAvatarDraftWriteCliOptions = {}): Promise<string> {
  const bodyText = options.textFile !== undefined ? readTextFile(options.textFile) : options.text;
  if (bodyText === undefined) throw new Error('请传 --text 或 --text-file');
  const draft = await callDaemon<Record<string, unknown>>(requireDaemon(options.daemonDir), `/api/lark-avatar/drafts/${encodeURIComponent(id)}`, 'PATCH', { body: bodyText });
  if (options.json) return `${JSON.stringify({ ok: true, draft }, null, 2)}\n`;
  return `已更新草稿 ${id}。\n`;
}

export async function runLarkAvatarDraftSend(id: string, options: LarkAvatarDraftWriteCliOptions = {}): Promise<string> {
  const bodyText = options.textFile !== undefined ? readTextFile(options.textFile) : options.text;
  const draft = await callDaemon<Record<string, unknown>>(requireDaemon(options.daemonDir), `/api/lark-avatar/drafts/${encodeURIComponent(id)}/send`, 'POST', bodyText !== undefined ? { body: bodyText } : {});
  if (options.json) return `${JSON.stringify({ ok: true, draft }, null, 2)}\n`;
  return `已发送草稿 ${id}。\n`;
}

export async function runLarkAvatarDraftDiscard(id: string, options: LarkAvatarCommonCliOptions = {}): Promise<string> {
  const draft = await callDaemon<Record<string, unknown>>(requireDaemon(options.daemonDir), `/api/lark-avatar/drafts/${encodeURIComponent(id)}/discard`, 'POST', {});
  if (options.json) return `${JSON.stringify({ ok: true, draft }, null, 2)}\n`;
  return `已丢弃草稿 ${id}。\n`;
}
