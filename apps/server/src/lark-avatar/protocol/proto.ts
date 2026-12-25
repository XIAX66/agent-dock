import { readFileSync } from 'node:fs';
import { gunzipSync, inflateSync } from 'node:zlib';
import type { List, ListItem, PhrasingContent, RootContent, Table } from 'mdast';
import protobuf from 'protobufjs';
import { generateRequestCid, generateRequestId } from './ids.js';
import { markdownTableRows, parseMarkdown, phrasingToPlainText } from './markdown.js';

const schema = readFileSync(new URL('./lark.proto', import.meta.url), 'utf8');
const root = protobuf.parse(schema, { keepCase: true }).root;

const type = (name: string) => root.lookupType(`lark.${name}`);
const toObjectOptions = {
  longs: String,
  enums: Number,
  bytes: Buffer,
  defaults: false,
  arrays: true,
  objects: true,
  oneofs: true
} as const;

const decodeObject = <T>(name: string, bytes: Uint8Array): T => {
  const messageType = type(name);
  return messageType.toObject(messageType.decode(bytes), toObjectOptions) as T;
};

const encodeObject = (name: string, value: Record<string, unknown>): Buffer =>
  // int64 由 protobufjs 的 Long 处理；string 输入不会被转成 JS Number。
  Buffer.from(type(name).encode(type(name).fromObject(value)).finish());

export interface LarkFrame {
  seqid?: string;
  logid?: string;
  service?: number;
  method?: number;
  headers?: Array<{ key?: string; value?: string }>;
  payloadEncoding?: string;
  payloadType?: string;
  payload?: Buffer;
}

export interface LarkPacket {
  sid?: string;
  payloadType?: number;
  cmd?: number;
  status?: number;
  payload?: Buffer;
  cid?: string;
  command?: number;
  cursor?: string;
  compactedSids?: number[];
}

export interface DecodedFrame {
  frame: LarkFrame;
  packet?: LarkPacket;
  json?: unknown;
}

export interface LarkMessageImage {
  /** 飞书图片/表情包资源 key（如 img_v3_... / img_v2_... / v3_...），用于通过个人账号文件网关下载。 */
  imageKey: string;
  /** standalone：独立图片消息（type=5）；inline：富文本/文本内嵌图片（TAG.IMG）；sticker：表情包（type=10）。 */
  source: 'standalone' | 'inline' | 'sticker';
  width?: number;
  height?: number;
  alt?: string;
  urls?: string[];
}

export interface LarkIncomingMessage {
  messageId: string;
  type: number;
  fromId: string;
  chatId: string;
  chatType: number;
  createTime: number;
  content: string;
  /** 消息包含的图片附件元数据（独立图片 type=5 或富文本/文本内嵌图），按出现顺序去重。 */
  images?: LarkMessageImage[];
  rootId: string;
  parentId: string;
  threadId: string;
  position: number;
  cid: string;
  atUserIds: string[];
  atMe: boolean;
  raw: Record<string, unknown>;
}

export interface LarkChatInfo {
  id: string;
  /** OpenAPI 的 oc_* chat_id；Web 端群列表不保证返回。 */
  openChatId?: string;
  /** 会话最新一条消息的 Web 内部 ID；部分拉群响应会附带。 */
  lastMessageId?: string;
  name: string;
  type: number;
  chatMode: number;
  userCount: number;
  memberCount: number;
  lastMessagePosition: number;
  avatarUrl: string;
}

export interface LarkChatterInfo {
  id: string;
  name: string;
  avatarUrl: string;
  email: string;
}

export interface LarkFeedCard {
  id: string;
  type: number;
  updateTime: number;
  parentCardId: string;
}

const asBuffer = (value: unknown): Buffer => {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === 'string') return Buffer.from(value, 'binary');
  return Buffer.alloc(0);
};

const feishuCdnImageQuery = '~?image_size=noop&cut_type=&quality=&format=image&sticker_format=.webp';

/**
 * 群头像只会下发 pstatp.com 的 origin 地址，这个域在部分网络（如新加坡）无法解析，
 * 而飞书 CDN 用同一个资源 key 提供等价图片。统一换到 CDN，历史数据也走这里。
 */
export const normalizeAvatarUrl = (url: string): string => {
  const secure = url.startsWith('http://') ? `https://${url.slice(7)}` : url;
  const origin = /^https:\/\/p\d+\.pstatp\.com\/origin\/([^?#]+)(?:\?.*)?$/.exec(secure);
  return origin ? `https://s1-imfile.feishucdn.com/static-resource/v1/${origin[1]}${feishuCdnImageQuery}` : secure;
};

const imageUrl = (value: unknown): string => {
  if (!value || typeof value !== 'object') return '';
  const image = value as Record<string, unknown>;
  for (const key of ['secureUrls', 'urls']) {
    const urls = image[key];
    if (Array.isArray(urls) && urls.length) return normalizeAvatarUrl(String(urls[0] ?? ''));
    if (typeof urls === 'string' && urls) return normalizeAvatarUrl(urls);
  }
  return '';
};

const framePayload = (frame: LarkFrame): Buffer => {
  const payload = asBuffer(frame.payload);
  const encoding = (frame.payloadEncoding ?? '').toLowerCase();
  if (encoding === 'gzip' || (!encoding && payload[0] === 0x1f && payload[1] === 0x8b)) {
    return gunzipSync(payload);
  }
  if (encoding === 'deflate' || encoding === 'zlib') return inflateSync(payload);
  return payload;
};

export const decodeFrame = (raw: Buffer): DecodedFrame => {
  const frame = decodeObject<LarkFrame>('Frame', raw);
  const encoding = (frame.payloadEncoding ?? '').toLowerCase();
  if (encoding === 'json') {
    try {
      return { frame, json: JSON.parse(asBuffer(frame.payload).toString('utf8')) };
    } catch {
      return { frame, json: undefined };
    }
  }
  const packet = decodeObject<LarkPacket>('improto.Packet', framePayload(frame));
  return { frame, packet };
};

export const decodePacket = (raw: Uint8Array): LarkPacket =>
  decodeObject<LarkPacket>('improto.Packet', raw);

export const encodePacket = (packet: LarkPacket): Buffer =>
  encodeObject('improto.Packet', packet as Record<string, unknown>);

export const encodeFrame = (packet: LarkPacket): Buffer => {
  const packetBytes = encodePacket(packet);
  const seconds = Math.floor(Date.now() / 1000);
  return encodeObject('Frame', {
    seqid: seconds,
    logid: seconds,
    service: 1,
    method: 1,
    headers: [{ key: 'x-request-time', value: String(Date.now()) }],
    payloadType: 'pb',
    payload: packetBytes
  });
};

export const encodeAckPacket = (sid: string): Buffer =>
  encodeFrame({ sid, payloadType: 1, cmd: 1, payload: Buffer.from([0x08, 0x00]) });

export const encodeHeartbeatPacket = (): Buffer =>
  encodeFrame({ payloadType: 1, cmd: 4 });

export const encodePullSidsRequest = (sids: string[]): Buffer =>
  encodeObject('improto.PullPacketsBySidsRequest', { sids });

export const decodePullSidsResponse = (payload: Buffer): LarkPacket[] => {
  const response = decodeObject<{ packets?: Record<string, LarkPacket> }>('improto.PullPacketsBySidsResponse', payload);
  return Object.values(response.packets ?? {});
};

export const encodePullChatsRequest = (chatIds: string[]): Buffer =>
  encodeObject('chats.PullChatsByIdsRequest', { chatIds });

export const decodeChatsResponse = (payload: Buffer): LarkChatInfo[] => {
  const response = decodeObject<{ chats?: Record<string, Record<string, unknown>> }>('chats.PullChatsByIdsResponse', payload);
  return Object.values(response.chats ?? {}).map(chat => ({
    id: String(chat.id ?? ''),
    ...(chat.openChatId ? { openChatId: String(chat.openChatId) } : {}),
    ...(chat.lastMessageId ? { lastMessageId: String(chat.lastMessageId) } : {}),
    name: String(chat.name ?? ''),
    type: Number(chat.type ?? 0),
    chatMode: Number(chat.chatMode ?? 0),
    userCount: Number(chat.userCount ?? 0),
    memberCount: Number(chat.memberCount ?? 0),
    lastMessagePosition: Number(chat.lastMessagePosition ?? 0),
    avatarUrl: imageUrl(chat.avatar) || imageUrl(chat.miniAvatar)
  }));
};

export const encodePullChattersRequest = (chatterIds: string[]): Buffer =>
  encodeObject('chatters.PullChattersByIdsRequest', { chatterIds, needBotInfo: true });

export const decodeChattersResponse = (payload: Buffer): LarkChatterInfo[] => {
  const response = decodeObject<{ chatters?: Record<string, Record<string, unknown>> }>('chatters.PullChattersByIdsResponse', payload);
  return Object.values(response.chatters ?? {}).map(chatter => ({
    id: String(chatter.id ?? ''),
    name: String(chatter.name ?? chatter.enUsName ?? ''),
    avatarUrl: normalizeAvatarUrl(String(chatter.avatarUrl ?? '')) || imageUrl(chatter.avatarImage),
    email: String(chatter.email || chatter.enterpriseEmail || '')
  }));
};

export const encodePullFeedCardsRequest = (): Buffer =>
  encodeObject('feed.PullFeedCardsRequest', { type: 1, pullType: 1, count: 100 });

export const decodeFeedCardsResponse = (payload: Buffer): LarkFeedCard[] => {
  const response = decodeObject<{ cards?: Array<Record<string, unknown>> }>('feed.PullFeedCardsResponse', payload);
  return (response.cards ?? []).map(card => ({
    id: String(card.id ?? ''),
    type: Number(card.type ?? 0),
    updateTime: Number(card.updateTime ?? 0),
    parentCardId: String(card.parentCardId ?? '')
  }));
};

export const encodePullMessagesByIdsRequest = (messageIds: string[]): Buffer =>
  encodeObject('messages.PullMessagesByIdsRequest', { messageIds });

export const decodePullMessagesByIdsResponse = (payload: Buffer): LarkIncomingMessage[] => {
  const response = decodeObject<{ messages?: Record<string, Record<string, unknown>> }>('messages.PullMessagesByIdsResponse', payload);
  return Object.values(response.messages ?? {}).map(message => decodeMessage(message, false));
};

export const encodePullMessagesByPositionsRequest = (chatId: string, positions: number[]): Buffer =>
  encodeObject('messages.PullMessagesByPositionsRequest', { chatId, positions });

export const decodePullMessagesByPositionsResponse = (payload: Buffer): LarkIncomingMessage[] => {
  const response = decodeObject<{ messages?: Record<string, Record<string, unknown>> }>(
    'messages.PullMessagesByPositionsResponse',
    payload
  );
  return Object.values(response.messages ?? {}).map(message => decodeMessage(message, false));
};

export const decodePushMessages = (payload: Buffer): LarkIncomingMessage[] => {
  if (!payload.length) return [];
  const response = decodeObject<{
    messages?: Record<string, Record<string, unknown>>;
    messagesAtMe?: Record<string, boolean>;
  }>('messages.PushMessagesRequest', payload);
  const atMe = response.messagesAtMe ?? {};
  return Object.entries(response.messages ?? {}).map(([key, message]) =>
    decodeMessage(message, Boolean(atMe[String(message.id ?? key)] ?? atMe[key]))
  );
};

export const decodeBatchCopyMessages = (payload: Buffer): { ids: string[]; messages: LarkIncomingMessage[] } => {
  const response = decodeObject<{ messageIds?: string[]; lastMessage?: Record<string, unknown> }>(
    'messages.PushBatchCopyMessages',
    payload
  );
  const ids = (response.messageIds ?? []).map(String);
  const last = response.lastMessage && response.lastMessage.id
    ? [decodeMessage(response.lastMessage, false)]
    : [];
  return { ids, messages: last };
};

export const decodeMessage = (message: Record<string, unknown>, atMe: boolean): LarkIncomingMessage => {
  const messageType = Number(message.type ?? 0);
  const contentBuffer = asBuffer(message.content);
  const images = extractMessageImages(messageType, contentBuffer);
  const atUserIds = [
    ...((message.atOutChatterIds as string[] | undefined) ?? []),
    ...((message.atUserIdList as string[] | undefined) ?? [])
  ].map(String);
  return {
    messageId: String(message.id ?? ''),
    type: messageType,
    fromId: String(message.fromId ?? ''),
    chatId: String(message.chatId ?? message.channelId ?? ''),
    chatType: Number(message.chatType ?? 0),
    createTime: Number(message.createTime ?? 0),
    content: decodeMessageContent(messageType, contentBuffer),
    ...(images.length ? { images } : {}),
    rootId: String(message.rootId ?? ''),
    parentId: String(message.parentId ?? ''),
    threadId: String(message.threadId ?? ''),
    position: Number(message.position ?? 0),
    cid: String(message.cid ?? ''),
    atUserIds,
    atMe,
    raw: {
      id: message.id,
      type: message.type,
      fromId: message.fromId,
      fromType: message.fromType,
      chatId: message.chatId,
      channelId: message.channelId,
      chatType: message.chatType,
      rootId: message.rootId,
      parentId: message.parentId,
      threadId: message.threadId,
      position: message.position,
      createTime: message.createTime,
      cid: message.cid,
      ...(images.length ? { imageKeys: images.map(image => image.imageKey) } : {})
    }
  };
};

/** x-command 25：给消息添加表情回应。 */
export const encodePutReactionRequest = (messageId: string, reactionType: string): Buffer =>
  encodeObject('reactions.PutReactionRequest', { messageId, reactionType });

export const decodePutReactionRequest = (payload: Buffer): { messageId?: string; reactionType?: string } =>
  decodeObject('reactions.PutReactionRequest', payload);

export const decodePutReactionResponse = (payload: Buffer): { count?: number } =>
  decodeObject('reactions.PutReactionResponse', payload);

export const encodePutReactionResponse = (count: number): Buffer =>
  encodeObject('reactions.PutReactionResponse', { count });

/** x-command 26：撤回消息上的表情回应。 */
export const encodeDeleteReactionRequest = (messageId: string, reactionType: string): Buffer =>
  encodeObject('reactions.DeleteReactionRequest', { messageId, reactionType });

export const decodeDeleteReactionRequest = (payload: Buffer): { messageId?: string; reactionType?: string } =>
  decodeObject('reactions.DeleteReactionRequest', payload);

export const decodeDeleteReactionResponse = (payload: Buffer): { count?: number } =>
  decodeObject('reactions.DeleteReactionResponse', payload);

export const encodeDeleteReactionResponse = (count: number): Buffer =>
  encodeObject('reactions.DeleteReactionResponse', { count });

export interface LarkMention {
  /**
   * 飞书数字 user_id（不是 open_id）。内部链路只传十进制 string；
   * number 仅保留给测试/旧调用的安全整数，bigint 供直接调用者使用。
   */
  userId: string | number | bigint;
  /** 展示名，不含前导 @。 */
  content: string;
  /** @ 在 text 中的起始下标（UTF-16 code unit）。省略时按正文顺序查找。 */
  offset?: number;
}

const MAX_INT64 = 9223372036854775807n;

const normalizeMentionUserId = (raw: LarkMention['userId']): string => {
  if (typeof raw === 'number' && !Number.isSafeInteger(raw)) {
    throw new Error('飞书 @ 提及的 userId 必须是安全整数或十进制字符串');
  }
  const value = String(raw).trim();
  if (value.startsWith('ou_')) {
    throw new Error(`飞书 @ 提及需要数字 user_id，不能使用 open_id（${value}）；协议层不做 open_id 兑换`);
  }
  if (!/^\d+$/.test(value)) {
    throw new Error(`飞书 @ 提及的 userId 必须是十进制数字，收到 ${JSON.stringify(value)}`);
  }
  const id = BigInt(value);
  if (id <= 0n || id > MAX_INT64) {
    throw new Error(`飞书 @ 提及的 userId 超出 int64 范围：${value}`);
  }
  return id.toString();
};

const normalizeMentionContent = (raw: string): string => {
  if (typeof raw !== 'string') throw new Error('飞书 @ 提及的 content 必须是字符串');
  const content = raw.startsWith('@') ? raw.slice(1) : raw;
  if (!content.trim()) throw new Error('飞书 @ 提及的 content（显示名）不能为空');
  return content;
};

interface LocatedMention {
  offset: number;
  token: string;
  userId: string;
  content: string;
}

const locateMentions = (text: string, mentions: LarkMention[]): LocatedMention[] => {
  let cursor = 0;
  const located = mentions.map(mention => {
    const content = normalizeMentionContent(mention.content);
    const userId = normalizeMentionUserId(mention.userId);
    const token = `@${content}`;
    let offset: number;
    if (mention.offset === undefined) {
      offset = text.indexOf(token, cursor);
      if (offset < 0) throw new Error(`飞书 @ 提及 ${token} 未在正文中找到`);
    } else {
      offset = mention.offset;
      if (!Number.isInteger(offset) || offset < 0) {
        throw new Error(`飞书 @ 提及的 offset 必须是非负整数，收到 ${String(mention.offset)}`);
      }
      if (text.slice(offset, offset + token.length) !== token) {
        throw new Error(`飞书 @ 提及 offset=${offset} 与正文不匹配，期望 ${token}`);
      }
    }
    if (offset < cursor) throw new Error('飞书 @ 提及的 offset 不能重叠或乱序');
    cursor = offset + token.length;
    return { offset, token, userId, content };
  });
  return located;
};

type RichTextSegment =
  | { kind: 'text'; content: string }
  | { kind: 'at'; content: string; userId: string };

const buildMessageSegments = (text: string, mentions: LarkMention[]): RichTextSegment[] => {
  if (!mentions.length) return [{ kind: 'text', content: text }];
  const located = locateMentions(text, mentions);
  const segments: RichTextSegment[] = [];
  let cursor = 0;
  for (const mention of located) {
    if (mention.offset > cursor) segments.push({ kind: 'text', content: text.slice(cursor, mention.offset) });
    segments.push({ kind: 'at', content: mention.content, userId: mention.userId });
    cursor = mention.offset + mention.token.length;
  }
  if (cursor < text.length) segments.push({ kind: 'text', content: text.slice(cursor) });
  return segments;
};

const applyReplyTarget = (
  request: Record<string, unknown>,
  input: { rootId?: string; parentId?: string; quote?: boolean; threadChat?: boolean }
): void => {
  const rootId = input.rootId || input.parentId;
  const parentId = input.parentId || input.rootId;
  if (!rootId) return;
  request.rootId = rootId;
  request.parentId = parentId;
  if (!input.quote && !input.threadChat) request.isReplyInThread = true;
};

interface InlineStyleFlags {
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
}

interface RichTextElementRecord {
  tag: number;
  property: Buffer;
  style?: Record<string, string>;
  childIds?: string[];
}

export interface BuiltRichText {
  richText: Record<string, unknown>;
  atUserIds: string[];
}

const HEADING_TAGS: Record<number, number> = {
  1: 23,
  2: 24,
  3: 25,
  4: 44,
  5: 45,
  6: 46
};

const isSafeHref = (url: string): boolean => /^(?:https?:|mailto:)/i.test(url.trim());

const isBackslashEscapedAt = (source: string, offset: number): boolean => {
  let slashes = 0;
  for (let i = offset - 1; i >= 0 && source[i] === '\\'; i -= 1) {
    slashes += 1;
  }
  return slashes % 2 === 1;
};

const countOccurrences = (haystack: string, needle: string): number => {
  if (!needle) return 0;
  let count = 0;
  let idx = 0;
  while (true) {
    const found = haystack.indexOf(needle, idx);
    if (found < 0) break;
    count += 1;
    idx = found + 1;
  }
  return count;
};

const formatFencedCode = (value: string, lang?: string | null): string => {
  const normalized = value.replace(/\r\n/g, '\n').replace(/\n+$/, '');
  const backtickRuns = [...normalized.matchAll(/`+/g)].map(match => match[0].length);
  const fence = '`'.repeat(Math.max(3, ...backtickRuns.map(len => len + 1)));
  const cleanLang = (lang ?? '').trim();
  return normalized ? `${fence}${cleanLang}\n${normalized}\n${fence}` : `${fence}${cleanLang}\n${fence}`;
};

/**
 * 构造飞书 Web POST（type=2）富文本：
 * - 以 TAG.DOCS (22) 为根节点、version = 1、顺序数字元素 ID；
 * - 所有容器与叶子节点均显式填充 property（空容器为 Buffer.alloc(0)），满足网关 proto2 字段存在校验；
 * - 粗体/斜体/删除线同时写入 element.style 与 elements.styles/styleRefs；
 * - 代码块使用 TAG.MARKDOWN (49) 围栏节点承载，避免旧 CODE_BLOCK 渲染空框；
 * - 表格通过 markdownTableRows() 按行展开保留列名与单元格富文本；
 * - @ 提及按原 Markdown 源偏移精确定位，遇到转义/实体解码偏移漂移时仅接受唯一匹配防误通知。
 */
export class RichTextBuilder {
  private seq = 0;
  private readonly dictionary: Record<string, RichTextElementRecord> = {};
  private readonly styles: Array<{ name: string; value: string }> = [];
  private readonly styleIndex = new Map<string, number>();
  private readonly styleRefs = new Map<string, number[]>();
  private readonly atIds: string[] = [];
  private readonly anchorIds: string[] = [];
  private readonly markdownIds: string[] = [];
  private readonly emittedAtUserIds: string[] = [];
  private readonly emittedAtUserIdSet = new Set<string>();
  private readonly innerParts: string[] = [];
  private readonly consumedMentions = new Set<number>();

  constructor(
    private readonly sourceText: string,
    private readonly locatedMentions: LocatedMention[] = []
  ) {}

  private nextId(): string {
    this.seq += 1;
    return String(this.seq);
  }

  private styleEntries(flags?: InlineStyleFlags): Array<[string, string]> {
    if (!flags) return [];
    const entries: Array<[string, string]> = [];
    if (flags.bold) entries.push(['fontWeight', 'bold']);
    if (flags.italic) entries.push(['fontStyle', 'italic']);
    if (flags.strike) entries.push(['-lark-textDecoration', 'lineThrough']);
    return entries;
  }

  private registerStyle(name: string, value: string): void {
    const key = `${name}\u0000${value}`;
    let idx = this.styleIndex.get(key);
    if (idx === undefined) {
      idx = this.styles.length;
      this.styleIndex.set(key, idx);
      this.styles.push({ name, value });
    }
    let refs = this.styleRefs.get(name);
    if (!refs) {
      refs = [];
      this.styleRefs.set(name, refs);
    }
    if (!refs.includes(idx)) refs.push(idx);
  }

  private addNode(
    tag: number,
    options: { property?: Buffer; childIds?: string[]; styles?: InlineStyleFlags } = {}
  ): string {
    const id = this.nextId();
    const record: RichTextElementRecord = {
      tag,
      property: options.property ?? Buffer.alloc(0)
    };
    if (options.childIds?.length) record.childIds = options.childIds;
    const entries = this.styleEntries(options.styles);
    if (entries.length) {
      const styleMap: Record<string, string> = {};
      for (const [name, value] of entries) {
        styleMap[name] = value;
        this.registerStyle(name, value);
      }
      record.style = styleMap;
    }
    this.dictionary[id] = record;
    return id;
  }

  private endBlockLine(): void {
    if (this.innerParts.length && !this.innerParts[this.innerParts.length - 1]!.endsWith('\n')) {
      this.innerParts.push('\n');
    }
  }

  private addText(content: string, styles?: InlineStyleFlags): string {
    this.innerParts.push(content);
    return this.addNode(TAG.TEXT, {
      property: encodeObject('entities.RichTextElement.TextProperty', { content }),
      styles
    });
  }

  private addAt(userId: string, content: string): string {
    this.innerParts.push(`@${content}`);
    const id = this.addNode(TAG.AT, {
      property: encodeObject('entities.RichTextElement.AtProperty', { userId, content })
    });
    this.atIds.push(id);
    if (!this.emittedAtUserIdSet.has(userId)) {
      this.emittedAtUserIdSet.add(userId);
      this.emittedAtUserIds.push(userId);
    }
    return id;
  }

  private addAnchor(label: string, href: string, styles?: InlineStyleFlags): string {
    const display = label || href;
    this.innerParts.push(display);
    const isCustom = Boolean(label && label !== href);
    const id = this.addNode(TAG.A, {
      property: encodeObject('entities.RichTextElement.AnchorProperty', {
        href,
        content: display,
        textContent: display,
        ...(isCustom ? { isCustom: true, scene: 3 } : {})
      }),
      styles
    });
    this.anchorIds.push(id);
    return id;
  }

  private addInlineCode(value: string, styles?: InlineStyleFlags): string {
    const childId = this.addText(value, styles);
    return this.addNode(TAG.CODE, { childIds: [childId] });
  }

  private addCodeBlock(value: string, lang?: string | null): string {
    const fenced = formatFencedCode(value, lang);
    this.innerParts.push(value.replace(/\r\n/g, '\n').replace(/\n+$/, ''));
    this.endBlockLine();
    const id = this.addNode(TAG.MARKDOWN, {
      property: encodeObject('entities.RichTextElement.MarkdownProperty', { content: fenced })
    });
    this.markdownIds.push(id);
    return id;
  }

  private renderTextNode(
    value: string,
    styles?: InlineStyleFlags,
    sourceRange?: { start: number; end: number }
  ): string[] {
    if (!value) return [];
    if (!this.locatedMentions.length || !sourceRange) {
      return [this.addText(value, styles)];
    }

    const { start: nodeStart, end: nodeEnd } = sourceRange;
    const candidates: Array<{ index: number; mention: LocatedMention }> = [];
    for (let i = 0; i < this.locatedMentions.length; i += 1) {
      if (this.consumedMentions.has(i)) continue;
      const mention = this.locatedMentions[i]!;
      if (mention.offset >= nodeStart && mention.offset + mention.token.length <= nodeEnd) {
        candidates.push({ index: i, mention });
      }
    }
    if (!candidates.length) {
      return [this.addText(value, styles)];
    }

    const rawSlice = this.sourceText.slice(nodeStart, nodeEnd);
    const exactMapping = rawSlice === value;
    const ids: string[] = [];
    let cursor = 0;

    for (const { index, mention } of candidates) {
      if (isBackslashEscapedAt(this.sourceText, mention.offset)) continue;
      let matchPos = -1;
      if (exactMapping) {
        const rel = mention.offset - nodeStart;
        if (rel >= cursor && value.slice(rel, rel + mention.token.length) === mention.token) {
          matchPos = rel;
        }
      } else if (countOccurrences(value, mention.token) === 1) {
        const found = value.indexOf(mention.token, cursor);
        if (found >= cursor) matchPos = found;
      }
      if (matchPos < 0) continue;

      if (matchPos > cursor) {
        ids.push(this.addText(value.slice(cursor, matchPos), styles));
      }
      ids.push(this.addAt(mention.userId, mention.content));
      this.consumedMentions.add(index);
      cursor = matchPos + mention.token.length;
    }

    if (cursor < value.length) {
      ids.push(this.addText(value.slice(cursor), styles));
    }
    return ids.length ? ids : [this.addText(value, styles)];
  }

  private renderPhrasing(nodes: PhrasingContent[], styles?: InlineStyleFlags): string[] {
    const ids: string[] = [];
    for (const node of nodes) {
      switch (node.type) {
        case 'text': {
          const start = node.position?.start.offset;
          const end = node.position?.end.offset;
          const range = typeof start === 'number' && typeof end === 'number' ? { start, end } : undefined;
          ids.push(...this.renderTextNode(node.value, styles, range));
          break;
        }
        case 'strong':
          ids.push(...this.renderPhrasing(node.children, { ...styles, bold: true }));
          break;
        case 'emphasis':
          ids.push(...this.renderPhrasing(node.children, { ...styles, italic: true }));
          break;
        case 'delete':
          ids.push(...this.renderPhrasing(node.children, { ...styles, strike: true }));
          break;
        case 'inlineCode':
          ids.push(this.addInlineCode(node.value, styles));
          break;
        case 'link': {
          const label = phrasingToPlainText(node.children).trim();
          const url = node.url?.trim() ?? '';
          if (url && isSafeHref(url)) {
            ids.push(this.addAnchor(label || url, url, styles));
          } else if (node.children.length) {
            ids.push(...this.renderPhrasing(node.children, styles));
          } else if (url) {
            ids.push(this.addText(url, styles));
          }
          break;
        }
        case 'image': {
          const alt = node.alt?.trim() ?? '';
          const url = node.url?.trim() ?? '';
          if (url && isSafeHref(url)) {
            ids.push(this.addAnchor(alt || url, url, styles));
          } else if (alt) {
            ids.push(this.addText(alt, styles));
          }
          break;
        }
        case 'break':
          ids.push(this.addText('\n', styles));
          break;
        case 'html':
          if (node.value) ids.push(this.addText(node.value, styles));
          break;
        default: {
          const fallback = phrasingToPlainText([node]);
          if (fallback) ids.push(this.addText(fallback, styles));
          break;
        }
      }
    }
    return ids;
  }

  private renderListItem(item: ListItem): string {
    const childIds: string[] = [];
    const checkboxPrefix = item.checked === true ? '[x] ' : item.checked === false ? '[ ] ' : '';
    let prefixed = false;

    for (let i = 0; i < item.children.length; i += 1) {
      const child = item.children[i]!;
      if (i === 0 && child.type === 'paragraph') {
        if (checkboxPrefix) {
          childIds.push(this.addText(checkboxPrefix));
          prefixed = true;
        }
        childIds.push(...this.renderPhrasing(child.children));
        this.endBlockLine();
      } else {
        if (checkboxPrefix && !prefixed) {
          childIds.push(this.addText(checkboxPrefix));
          prefixed = true;
        }
        childIds.push(...this.renderBlock(child));
      }
    }
    if (!childIds.length) {
      childIds.push(this.addText(checkboxPrefix));
      this.endBlockLine();
    }
    return this.addNode(TAG.LI, { childIds });
  }

  private renderList(node: List): string[] {
    const itemIds = node.children.map(item => this.renderListItem(item));
    if (!itemIds.length) return [];
    if (node.ordered) {
      const start = typeof node.start === 'number' && Number.isFinite(node.start) && node.start >= 0
        ? Math.floor(node.start)
        : 1;
      return [this.addNode(TAG.OL, {
        property: encodeObject('entities.RichTextElement.OLProperty', { type: 0, start }),
        childIds: itemIds
      })];
    }
    return [this.addNode(TAG.UL, {
      property: encodeObject('entities.RichTextElement.ULProperty', { type: 0 }),
      childIds: itemIds
    })];
  }

  private renderTable(table: Table): string[] {
    const rows = markdownTableRows(table);
    const blockIds: string[] = [];
    for (const row of rows) {
      const lineIds: string[] = [];
      row.cells.forEach((cell, idx) => {
        if (idx > 0) lineIds.push(this.addText(' | '));
        if (cell.header) lineIds.push(this.addText(`${cell.header}: `, { bold: true }));
        const rendered = this.renderPhrasing(cell.children);
        if (rendered.length) lineIds.push(...rendered);
        else lineIds.push(this.addText(cell.text));
      });
      if (lineIds.length) {
        this.endBlockLine();
        blockIds.push(this.addNode(TAG.P, { childIds: lineIds }));
      }
    }
    return blockIds;
  }

  private renderBlock(node: RootContent): string[] {
    switch (node.type) {
      case 'paragraph': {
        const inlineIds = this.renderPhrasing(node.children);
        const childIds = inlineIds.length ? inlineIds : [this.addText('')];
        this.endBlockLine();
        return [this.addNode(TAG.P, { childIds })];
      }
      case 'heading': {
        const tag = HEADING_TAGS[node.depth] ?? TAG.H3;
        const inlineIds = this.renderPhrasing(node.children);
        const childIds = inlineIds.length ? inlineIds : [this.addText('')];
        this.endBlockLine();
        return [this.addNode(tag, { childIds })];
      }
      case 'code':
        return [this.addCodeBlock(node.value, node.lang)];
      case 'blockquote': {
        const children = node.children.flatMap(child => this.renderBlock(child));
        if (!children.length) return [];
        return [this.addNode(TAG.QUOTE, { childIds: children })];
      }
      case 'list':
        return this.renderList(node);
      case 'thematicBreak':
        this.innerParts.push('---');
        this.endBlockLine();
        return [this.addNode(TAG.HR)];
      case 'table':
        return this.renderTable(node);
      case 'html': {
        const value = node.value.trim();
        if (!value) return [];
        const textId = this.addText(value);
        this.endBlockLine();
        return [this.addNode(TAG.P, { childIds: [textId] })];
      }
      default:
        return [];
    }
  }

  private renderPlainBody(text: string): string[] {
    const segments = buildMessageSegments(text, this.locatedMentions.map(m => ({
      userId: m.userId,
      content: m.content,
      offset: m.offset
    })));
    const lines: Array<RichTextSegment[]> = [[]];
    for (const segment of segments) {
      if (segment.kind === 'at') {
        lines[lines.length - 1]!.push(segment);
        continue;
      }
      const splitLines = segment.content.split(/\r?\n/);
      splitLines.forEach((line, idx) => {
        if (idx > 0) lines.push([]);
        if (line) lines[lines.length - 1]!.push({ kind: 'text', content: line });
      });
    }
    return lines.map(lineSegments => {
      const childIds = lineSegments.length
        ? lineSegments.map(seg => (seg.kind === 'at' ? this.addAt(seg.userId, seg.content) : this.addText(seg.content)))
        : [this.addText('')];
      this.endBlockLine();
      return this.addNode(TAG.P, { childIds });
    });
  }

  private renderQuoteFooter(footer: string): string {
    const lines = footer.trim().split(/\r?\n/);
    const paragraphIds = lines.map(line => {
      const textId = this.addText(line);
      this.endBlockLine();
      return this.addNode(TAG.P, { childIds: [textId] });
    });
    return this.addNode(TAG.QUOTE, { childIds: paragraphIds });
  }

  build(options: { markdown?: boolean; quoteFooter?: string }): BuiltRichText {
    const blockIds: string[] = [];
    if (options.markdown) {
      const tree = parseMarkdown(this.sourceText);
      for (const child of tree.children) {
        blockIds.push(...this.renderBlock(child));
      }
    } else if (this.sourceText.length > 0) {
      blockIds.push(...this.renderPlainBody(this.sourceText));
    }

    const footer = options.quoteFooter?.trim();
    if (footer) {
      blockIds.push(this.renderQuoteFooter(footer));
    }

    if (!blockIds.length) {
      const textId = this.addText(this.sourceText);
      blockIds.push(this.addNode(TAG.P, { childIds: [textId] }));
    }

    const docsId = this.addNode(TAG.DOCS, { childIds: blockIds });
    const innerText = this.innerParts.join('').trim() || this.sourceText || footer || '';

    const elements: Record<string, unknown> = {
      dictionary: this.dictionary
    };
    if (this.styles.length) {
      elements.styles = this.styles;
      const refs: Record<string, { styleIds: number[] }> = {};
      for (const [name, styleIds] of this.styleRefs) {
        refs[name] = { styleIds };
      }
      elements.styleRefs = refs;
    }

    const richText: Record<string, unknown> = {
      elementIds: [docsId],
      innerText,
      elements,
      version: 1
    };
    if (this.atIds.length) richText.atIds = this.atIds;
    if (this.anchorIds.length) richText.anchorIds = this.anchorIds;
    if (this.markdownIds.length) richText.markdownIds = this.markdownIds;

    return {
      richText,
      atUserIds: this.emittedAtUserIds
    };
  }
}

export const encodePutMessageRequest = (input: {
  chatId: string;
  text: string;
  mentions?: LarkMention[];
  rootId?: string;
  parentId?: string;
  quote?: boolean;
  threadChat?: boolean;
  markdown?: boolean;
  quoteFooter?: string;
}): Buffer => {
  const quoteFooter = input.quoteFooter?.trim() || undefined;
  if (input.markdown || quoteFooter) {
    const located = input.mentions?.length ? locateMentions(input.text, input.mentions) : [];
    const built = new RichTextBuilder(input.text, located).build({
      markdown: input.markdown,
      quoteFooter
    });
    const request: Record<string, unknown> = {
      type: 2,
      chatId: input.chatId,
      cid: generateRequestCid(),
      isNotified: true,
      version: 1,
      content: {
        richText: built.richText
      }
    };
    if (built.atUserIds.length) request.atUserIdList = built.atUserIds;
    applyReplyTarget(request, input);
    return encodeObject('messages.PutMessageRequest', request);
  }

  const segments = buildMessageSegments(input.text, input.mentions ?? []);
  const elementIds: string[] = [];
  const dictionary: Record<string, { tag: number; property: Buffer }> = {};
  for (const segment of segments) {
    const elementId = generateRequestCid();
    elementIds.push(elementId);
    dictionary[elementId] = segment.kind === 'text'
      ? {
          tag: TAG.TEXT,
          property: encodeObject('entities.RichTextElement.TextProperty', { content: segment.content })
        }
      : {
          tag: TAG.AT,
          property: encodeObject('entities.RichTextElement.AtProperty', {
            userId: segment.userId,
            content: segment.content
          })
        };
  }
  // AT 元素保留正文里的重复 @；atUserIdList 是通知集合，按首次出现去重。
  const atUserIds = [...new Set(
    segments.filter((segment): segment is Extract<RichTextSegment, { kind: 'at' }> => segment.kind === 'at')
      .map(segment => segment.userId)
  )];
  const request: Record<string, unknown> = {
    type: 4,
    chatId: input.chatId,
    cid: generateRequestCid(),
    isNotified: true,
    version: 1,
    content: {
      richText: {
        elementIds,
        innerText: input.text,
        elements: {
          dictionary
        }
      }
    }
  };
  if (atUserIds.length) request.atUserIdList = atUserIds;
  applyReplyTarget(request, input);
  return encodeObject('messages.PutMessageRequest', request);
};

export const encodePutImageMessageRequest = (input: {
  chatId: string;
  imageKey: string;
  rootId?: string;
  parentId?: string;
  quote?: boolean;
  threadChat?: boolean;
}): Buffer => {
  const imageKey = input.imageKey.trim();
  if (!imageKey) throw new Error('飞书图片消息缺少 imageKey');
  const request: Record<string, unknown> = {
    type: 5,
    chatId: input.chatId,
    cid: generateRequestCid(),
    isNotified: true,
    version: 1,
    content: {
      // 飞书 Web 网关要求 IMAGE 消息同时携带 imageKey(2) 与 cryptoToken(10)，缺后者会返回 HTTP 400。
      imageKey,
      cryptoToken: imageKey
    }
  };
  applyReplyTarget(request, input);
  return encodeObject('messages.PutMessageRequest', request);
};

export const encodePutFileMessageRequest = (input: {
  chatId: string;
  fileKey: string;
  fileName: string;
  fileSize: number;
  fileMime?: string;
  rootId?: string;
  parentId?: string;
  quote?: boolean;
  threadChat?: boolean;
}): Buffer => {
  const fileKey = input.fileKey.trim();
  if (!fileKey) throw new Error('飞书文件消息缺少 fileKey');
  const fileName = input.fileName.trim() || 'file';
  if (!Number.isFinite(input.fileSize) || input.fileSize < 0) {
    throw new Error(`飞书文件消息的 fileSize 无效：${String(input.fileSize)}`);
  }
  const content: Record<string, unknown> = {
    fileKey,
    fileName,
    fileSize: String(Math.floor(input.fileSize))
  };
  if (input.fileMime?.trim()) content.fileMime = input.fileMime.trim();
  const request: Record<string, unknown> = {
    type: 3,
    chatId: input.chatId,
    cid: generateRequestCid(),
    isNotified: true,
    version: 1,
    content
  };
  applyReplyTarget(request, input);
  return encodeObject('messages.PutMessageRequest', request);
};

export const decodePutMessageResponse = (content: Buffer): string => {
  if (!content.length) return '';
  const response = decodeObject<{ message?: { id?: string } }>('messages.PutMessageResponse', content);
  return String(response.message?.id ?? '');
};

export interface LarkPutTransmitMessageInput {
  chatId: string;
  messageId: string;
  cid?: string;
  /** 已有话题的 Web 内部 threadId；传入时按 TOPIC_ONLY 转发到该话题内。 */
  threadId?: string;
}

export interface LarkTransmitMessageResponse {
  messages: Record<string, { id: string; chatId?: string; threadId?: string }>;
  threadMessages: Record<string, { chatId: string; messageId: string; failed: boolean; cid: string }>;
}

/**
 * x-command 51（messages.PutTransmitMessageRequest）：以当前登录用户身份原样转发消息（含交互卡片）。
 * 飞书 Web 网关要求每个目标会话都携带 cids[chatId]（缺失时返回 400 "CIDs required"）；
 * 转发到已有话题时需通过 targets[chatId]（targetType=TOPIC_ONLY, threadIdsCidsMap={ [threadId]: cid }）声明目标话题。
 */
export const encodePutTransmitMessageRequest = (input: LarkPutTransmitMessageInput): Buffer => {
  const chatId = input.chatId.trim();
  if (!chatId) throw new Error('飞书消息转发缺少目标 chatId');
  const messageId = input.messageId.trim();
  if (!messageId) throw new Error('飞书消息转发缺少源 messageId');
  const cid = input.cid?.trim() || generateRequestCid();
  const threadId = input.threadId?.trim();
  const request: Record<string, unknown> = {
    chatIds: [chatId],
    messageId,
    cids: { [chatId]: cid }
  };
  if (threadId) {
    request.targets = {
      [chatId]: {
        targetType: 2, // TOPIC_ONLY
        threadIdsCidsMap: { [threadId]: cid }
      }
    };
  }
  return encodeObject('messages.PutTransmitMessageRequest', request);
};

export const decodePutTransmitMessageRequest = (payload: Buffer): {
  chatIds: string[];
  messageId: string;
  cids: Record<string, string>;
  targets: Record<string, { targetType: number; threadIdsCidsMap: Record<string, string> }>;
} => {
  const decoded = decodeObject<{
    chatIds?: string[];
    messageId?: string;
    cids?: Record<string, string>;
    targets?: Record<string, { targetType?: number; threadIdsCidsMap?: Record<string, string> }>;
  }>('messages.PutTransmitMessageRequest', payload);
  const targets: Record<string, { targetType: number; threadIdsCidsMap: Record<string, string> }> = {};
  for (const [chatId, target] of Object.entries(decoded.targets ?? {})) {
    targets[chatId] = {
      targetType: Number(target?.targetType ?? 0),
      threadIdsCidsMap: Object.fromEntries(
        Object.entries(target?.threadIdsCidsMap ?? {}).map(([k, v]) => [String(k), String(v)])
      )
    };
  }
  return {
    chatIds: (decoded.chatIds ?? []).map(String),
    messageId: String(decoded.messageId ?? ''),
    cids: Object.fromEntries(Object.entries(decoded.cids ?? {}).map(([k, v]) => [String(k), String(v)])),
    targets
  };
};

export const decodePutTransmitMessageResponse = (payload: Buffer): LarkTransmitMessageResponse => {
  if (!payload.length) return { messages: {}, threadMessages: {} };
  const decoded = decodeObject<{
    messages?: Record<string, { id?: string; chatId?: string; threadId?: string }>;
    threadMessages?: Record<string, { chatId?: string; message?: { id?: string }; failed?: boolean; cid?: string }>;
  }>('messages.PutTransmitMessageResponse', payload);
  const messages: LarkTransmitMessageResponse['messages'] = {};
  for (const [chatId, message] of Object.entries(decoded.messages ?? {})) {
    messages[chatId] = {
      id: String(message?.id ?? ''),
      ...(message?.chatId ? { chatId: String(message.chatId) } : {}),
      ...(message?.threadId ? { threadId: String(message.threadId) } : {})
    };
  }
  const threadMessages: LarkTransmitMessageResponse['threadMessages'] = {};
  for (const [threadId, info] of Object.entries(decoded.threadMessages ?? {})) {
    threadMessages[threadId] = {
      chatId: String(info?.chatId ?? ''),
      messageId: String(info?.message?.id ?? ''),
      failed: Boolean(info?.failed),
      cid: String(info?.cid ?? '')
    };
  }
  return { messages, threadMessages };
};

export const encodePutTransmitMessageResponse = (input: {
  messages?: Record<string, { id: string; chatId?: string; threadId?: string }>;
  threadMessages?: Record<string, { chatId?: string; message?: { id: string }; failed?: boolean; cid?: string }>;
}): Buffer => encodeObject('messages.PutTransmitMessageResponse', {
  ...(input.messages ? { messages: input.messages } : {}),
  ...(input.threadMessages ? { threadMessages: input.threadMessages } : {})
});

export const decodePutFileResponse = (payload: Buffer): { key: string } => {
  if (!payload.length) return { key: '' };
  const response = decodeObject<{ key?: string }>('pan.PutFileResponse', payload);
  return { key: String(response.key ?? '') };
};

export const encodePutFileResponse = (key: string): Buffer =>
  encodeObject('pan.PutFileResponse', { key });

export const encodeCreateFileUploadRequest = (input: {
  fileName: string;
  fileSize: number;
  fileType?: number;
}): Buffer =>
  encodeObject('pan.CreateFileUploadRequest', {
    fileType: input.fileType ?? 1,
    fileName: input.fileName,
    fileSize: String(Math.floor(input.fileSize))
  });

export const decodeCreateFileUploadRequest = (payload: Buffer): {
  fileType: number;
  fileName: string;
  fileSize: string;
} => {
  const decoded = decodeObject<{ fileType?: number; fileName?: string; fileSize?: string }>('pan.CreateFileUploadRequest', payload);
  return {
    fileType: Number(decoded.fileType ?? 0),
    fileName: String(decoded.fileName ?? ''),
    fileSize: String(decoded.fileSize ?? '0')
  };
};

export const decodeCreateFileUploadResponse = (payload: Buffer): { uploadId: string; isSwifted: boolean } => {
  if (!payload.length) return { uploadId: '', isSwifted: false };
  const decoded = decodeObject<{ uploadId?: string; isSwifted?: boolean }>('pan.CreateFileUploadResponse', payload);
  return {
    uploadId: String(decoded.uploadId ?? ''),
    isSwifted: Boolean(decoded.isSwifted)
  };
};

export const encodeCreateFileUploadResponse = (input: { uploadId: string; isSwifted?: boolean }): Buffer =>
  encodeObject('pan.CreateFileUploadResponse', {
    uploadId: input.uploadId,
    ...(input.isSwifted ? { isSwifted: true } : {})
  });

export const decodeUploadFilePartResponse = (payload: Buffer): { partId: number; crc32: number } => {
  if (!payload.length) return { partId: 0, crc32: 0 };
  const decoded = decodeObject<{ partId?: number; crc32?: number }>('pan.UploadFilePartResponse', payload);
  return {
    partId: Number(decoded.partId ?? 0) >>> 0,
    crc32: Number(decoded.crc32 ?? 0) >>> 0
  };
};

export const encodeUploadFilePartResponse = (input: { partId: number; crc32: number }): Buffer =>
  encodeObject('pan.UploadFilePartResponse', {
    partId: input.partId >>> 0,
    crc32: input.crc32 >>> 0
  });

export const encodeCompleteFileUploadRequest = (input: {
  uploadId: string;
  fileName: string;
  mime?: string;
  partToCrc32: Record<number, number>;
  fileType?: number;
}): Buffer => {
  const partToCrc32: Record<string, number> = {};
  for (const [partId, checksum] of Object.entries(input.partToCrc32)) {
    partToCrc32[partId] = Number(checksum) >>> 0;
  }
  return encodeObject('pan.CompleteFileUploadRequest', {
    uploadId: input.uploadId,
    fileType: input.fileType ?? 1,
    partToCrc32,
    fileName: input.fileName,
    ...(input.mime ? { mime: input.mime } : {})
  });
};

export const decodeCompleteFileUploadRequest = (payload: Buffer): {
  uploadId: string;
  fileType: number;
  partToCrc32: Record<string, number>;
  fileName: string;
  mime: string;
} => {
  const decoded = decodeObject<{
    uploadId?: string;
    fileType?: number;
    partToCrc32?: Record<string, number>;
    fileName?: string;
    mime?: string;
  }>('pan.CompleteFileUploadRequest', payload);
  const partToCrc32: Record<string, number> = {};
  for (const [key, value] of Object.entries(decoded.partToCrc32 ?? {})) {
    partToCrc32[key] = Number(value) >>> 0;
  }
  return {
    uploadId: String(decoded.uploadId ?? ''),
    fileType: Number(decoded.fileType ?? 0),
    partToCrc32,
    fileName: String(decoded.fileName ?? ''),
    mime: String(decoded.mime ?? '')
  };
};

export const decodeCompleteFileUploadResponse = (payload: Buffer): { code: number; cryptoToken: string } => {
  if (!payload.length) return { code: 0, cryptoToken: '' };
  const decoded = decodeObject<{ code?: number; cryptoToken?: string }>('pan.CompleteFileUploadResponse', payload);
  return {
    code: Number(decoded.code ?? 0),
    cryptoToken: String(decoded.cryptoToken ?? '')
  };
};

export const encodeCompleteFileUploadResponse = (input: { code?: number; cryptoToken?: string }): Buffer =>
  encodeObject('pan.CompleteFileUploadResponse', {
    ...(input.code !== undefined ? { code: input.code } : {}),
    ...(input.cryptoToken ? { cryptoToken: input.cryptoToken } : {})
  });

const TAG = {
  TEXT: 1,
  IMG: 2,
  P: 3,
  AT: 5,
  A: 6,
  EMOTION: 10,
  LINK: 17,
  MEDIA: 18,
  DOCS: 22,
  H1: 23,
  H2: 24,
  H3: 25,
  UL: 26,
  OL: 27,
  LI: 28,
  QUOTE: 29,
  CODE: 30,
  CODE_BLOCK: 31,
  HR: 32,
  CODE_BLOCK_V2: 37,
  H4: 44,
  H5: 45,
  H6: 46,
  MARKDOWN: 49
} as const;

const BLOCK_TAGS = new Set<number>([
  TAG.P, TAG.DOCS, TAG.H1, TAG.H2, TAG.H3, TAG.H4, TAG.H5, TAG.H6,
  TAG.UL, TAG.OL, TAG.LI, TAG.QUOTE, TAG.CODE_BLOCK, TAG.CODE_BLOCK_V2, TAG.HR, TAG.MARKDOWN
]);

const orderedListStart = (property: Buffer): number => {
  if (!property.length) return 1;
  try {
    const parsed = decodeObject<{ start?: number }>('entities.RichTextElement.OLProperty', property);
    if (typeof parsed.start === 'number' && Number.isFinite(parsed.start) && parsed.start >= 0) {
      return Math.floor(parsed.start);
    }
  } catch {
    // 忽略损坏的 OLProperty，回退默认从 1 开始编号。
  }
  return 1;
};

const extractRichText = (rich: Record<string, unknown> | undefined): string => {
  if (!rich) return '';
  const elements = rich.elements as { dictionary?: Record<string, Record<string, unknown>> } | undefined;
  const dictionary = elements?.dictionary ?? {};
  const seen = new Set<string>();
  let output = '';

  const leaf = (tag: number, property: Buffer) => {
    try {
      if (tag === TAG.TEXT || tag === TAG.P) {
        output += decodeObject<{ content?: string }>('entities.RichTextElement.TextProperty', property).content ?? '';
      } else if (tag === TAG.AT) {
        output += decodeObject<{ content?: string }>('entities.RichTextElement.AtProperty', property).content ?? '';
      } else if (tag === TAG.A || tag === TAG.LINK) {
        const anchor = decodeObject<{ href?: string; content?: string; textContent?: string; isCustom?: boolean; scene?: number }>(
          'entities.RichTextElement.AnchorProperty',
          property
        );
        if (anchor.content && anchor.content !== anchor.href && (anchor.isCustom || anchor.scene)) {
          output += `${anchor.content}(${anchor.href ?? ''})`;
        } else {
          output += anchor.href || anchor.content || anchor.textContent || '';
        }
      } else if (tag === TAG.CODE || tag === TAG.CODE_BLOCK) {
        output += decodeObject<{ content?: string }>('entities.RichTextElement.CodeBlockProperty', property).content ?? '';
      } else if (tag === TAG.MARKDOWN) {
        output += decodeObject<{ content?: string }>('entities.RichTextElement.MarkdownProperty', property).content ?? '';
      } else if (tag === TAG.HR) {
        output += '---';
      } else if (tag === TAG.IMG) {
        output += '[图片]';
      } else if (tag === TAG.EMOTION) {
        output += '[表情]';
      } else if (tag === TAG.MEDIA) {
        output += '[视频]';
      }
    } catch {
      // 未知属性按空叶子处理，不让一条坏消息毁掉整批推送。
    }
  };

  const walk = (key: string, ordered: boolean, listNumber: number) => {
    const element = dictionary[key];
    if (!element || seen.has(key)) return;
    seen.add(key);
    const tag = Number(element.tag ?? 0);
    const children = (element.childIds as string[] | undefined) ?? [];
    if (tag === TAG.LI) output += ordered ? `${listNumber}. ` : '- ';
    if (children.length) {
      if (BLOCK_TAGS.has(tag) && tag !== TAG.LI && output && !output.endsWith('\n')) output += '\n';
      const start = tag === TAG.OL ? orderedListStart(asBuffer(element.property)) : 1;
      children.forEach((child, childIndex) => walk(child, tag === TAG.OL, start + childIndex));
      if (BLOCK_TAGS.has(tag) && !output.endsWith('\n')) output += '\n';
    } else {
      if (BLOCK_TAGS.has(tag) && tag !== TAG.LI && output && !output.endsWith('\n')) output += '\n';
      leaf(tag, asBuffer(element.property));
      if (BLOCK_TAGS.has(tag) && output && !output.endsWith('\n')) output += '\n';
    }
  };

  const roots = ((rich.elementIds as string[] | undefined) ?? []).filter(key => key in dictionary);
  const listed = new Set(roots);
  const remaining = Object.keys(dictionary)
    .filter(key => !listed.has(key))
    .sort((left, right) => Number(left) - Number(right));
  for (const key of [...roots, ...remaining]) walk(key, false, 1);
  return output.trim();
};

const positiveInt = (value: unknown): number | undefined => {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : undefined;
};

const collectImageUrls = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  return [...new Set(
    value
      .map(item => (typeof item === 'string' ? item.trim() : ''))
      .filter(Boolean)
      .map(normalizeAvatarUrl)
  )];
};

const extractRichTextImages = (rich: Record<string, unknown> | undefined): LarkMessageImage[] => {
  if (!rich) return [];
  const elements = rich.elements as { dictionary?: Record<string, Record<string, unknown>> } | undefined;
  const dictionary = elements?.dictionary ?? {};
  const visited = new Set<string>();
  const seenKeys = new Set<string>();
  const images: LarkMessageImage[] = [];

  const collectImageElement = (element: Record<string, unknown>) => {
    if (Number(element.tag ?? 0) !== TAG.IMG) return;
    const propBuf = asBuffer(element.property);
    if (!propBuf.length) return;
    try {
      const prop = decodeObject<{
        urls?: string[];
        token?: string;
        originKey?: string;
        middleKey?: string;
        thumbKey?: string;
        originWidth?: number;
        originHeight?: number;
        alt?: string;
      }>('entities.RichTextElement.ImageProperty', propBuf);
      const imageKey = String(prop.originKey || prop.token || prop.middleKey || prop.thumbKey || '').trim();
      if (!imageKey || seenKeys.has(imageKey)) return;
      seenKeys.add(imageKey);
      const width = positiveInt(prop.originWidth);
      const height = positiveInt(prop.originHeight);
      const alt = typeof prop.alt === 'string' && prop.alt.trim() ? prop.alt.trim() : undefined;
      const urls = collectImageUrls(prop.urls);
      images.push({
        imageKey,
        source: 'inline',
        ...(width ? { width } : {}),
        ...(height ? { height } : {}),
        ...(alt ? { alt } : {}),
        ...(urls.length ? { urls } : {})
      });
    } catch {
      // 忽略损坏的单张内嵌图属性，继续解析其余元素。
    }
  };

  const walk = (key: string) => {
    const element = dictionary[key];
    if (!element || visited.has(key)) return;
    visited.add(key);
    const children = (element.childIds as string[] | undefined) ?? [];
    if (children.length) {
      for (const child of children) walk(child);
    } else {
      collectImageElement(element);
    }
  };

  const roots = ((rich.elementIds as string[] | undefined) ?? []).filter(key => key in dictionary);
  const indexedImages = ((rich.imageIds as string[] | undefined) ?? []).filter(key => key in dictionary);
  const listed = new Set([...roots, ...indexedImages]);
  const remaining = Object.keys(dictionary)
    .filter(key => !listed.has(key))
    .sort((left, right) => Number(left) - Number(right));
  for (const key of [...roots, ...indexedImages, ...remaining]) walk(key);
  return images;
};

interface DecodedImageVariant {
  key?: string;
  urls?: string[];
  width?: number;
  height?: number;
  secureKey?: string;
  secureUrls?: string[];
}

export const extractMessageImages = (messageType: number, content: Buffer): LarkMessageImage[] => {
  if (!content.length) return [];
  try {
    if (messageType === 5) {
      const decoded = decodeObject<{
        image?: {
          key?: string;
          imageKey?: string;
          origin?: DecodedImageVariant;
          middle?: DecodedImageVariant;
          thumbnail?: DecodedImageVariant;
          thumbnailWebp?: DecodedImageVariant;
        };
        imageV2?: {
          imageKey?: string;
        };
      }>('messages.ImageContent', content);
      const v2Key = String(decoded.imageV2?.imageKey ?? '').trim();
      const imageSet = decoded.image;
      const variant = imageSet?.origin ?? imageSet?.middle ?? imageSet?.thumbnail ?? imageSet?.thumbnailWebp;
      const imageKey = v2Key
        || String(imageSet?.origin?.key ?? '').trim()
        || String(imageSet?.imageKey ?? '').trim()
        || String(imageSet?.key ?? '').trim()
        || String(imageSet?.middle?.key ?? '').trim()
        || String(imageSet?.thumbnail?.key ?? '').trim()
        || String(imageSet?.origin?.secureKey ?? '').trim();
      if (!imageKey) return [];
      const width = positiveInt(variant?.width);
      const height = positiveInt(variant?.height);
      const urls = collectImageUrls([...(variant?.secureUrls ?? []), ...(variant?.urls ?? [])]);
      return [{
        imageKey,
        source: 'standalone',
        ...(width ? { width } : {}),
        ...(height ? { height } : {}),
        ...(urls.length ? { urls } : {})
      }];
    }
    if (messageType === 2) {
      const post = decodeObject<{ richText?: Record<string, unknown> }>('messages.PostContent', content);
      return extractRichTextImages(post.richText);
    }
    if (messageType === 4) {
      const text = decodeObject<{ richText?: Record<string, unknown> }>('messages.TextContent', content);
      return extractRichTextImages(text.richText);
    }
    if (messageType === 10) {
      const trimmed = content.toString('utf8').trim();
      if (trimmed.startsWith('{')) {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        const rawKey = [parsed.file_key, parsed.fileKey, parsed.image_key, parsed.imageKey, parsed.key]
          .find((v): v is string => typeof v === 'string' && v.trim().length > 0)?.trim() ?? '';
        if (!rawKey) return [];
        const width = positiveInt(typeof parsed.width === 'number' ? parsed.width : undefined);
        const height = positiveInt(typeof parsed.height === 'number' ? parsed.height : undefined);
        const alt = typeof parsed.alt === 'string' && parsed.alt.trim() ? parsed.alt.trim() : undefined;
        return [{
          imageKey: rawKey,
          source: 'sticker',
          ...(width ? { width } : {}),
          ...(height ? { height } : {}),
          ...(alt ? { alt } : {})
        }];
      }
      const sticker = decodeObject<{
        key?: string;
        width?: number;
        height?: number;
      }>('messages.StickerContent', content);
      const key = String(sticker.key ?? '').trim();
      if (!key) return [];
      const width = positiveInt(sticker.width);
      const height = positiveInt(sticker.height);
      return [{
        imageKey: key,
        source: 'sticker',
        ...(width ? { width } : {}),
        ...(height ? { height } : {})
      }];
    }
  } catch {
    return [];
  }
  return [];
};

export const decodeMessageContent = (messageType: number, content: Buffer): string => {
  if (!content.length) return '';
  try {
    if (messageType === 4) {
      const text = decodeObject<{ text?: string; richText?: Record<string, unknown> }>('messages.TextContent', content);
      return (extractRichText(text.richText) || text.text || '').trim();
    }
    if (messageType === 2) {
      const post = decodeObject<{ title?: string; text?: string; richText?: Record<string, unknown> }>('messages.PostContent', content);
      const body = extractRichText(post.richText) || post.text || '';
      return [post.title, body].filter(Boolean).join('\n').trim();
    }
    if (messageType === 5) return '[图片]';
    if (messageType === 3) return '[文件]';
    if (messageType === 7) return '[语音]';
    if (messageType === 10) return '[表情包]';
    if (messageType === 14) return '[卡片]';
    if (messageType === 11) return '[合并转发]';
    if (messageType === 15) return '[视频]';
    if (messageType === 6) return '[系统消息]';
  } catch {
    return '[消息解析失败]';
  }
  return `[消息类型 ${messageType}]`;
};

export const requestId = (): string => generateRequestId();
