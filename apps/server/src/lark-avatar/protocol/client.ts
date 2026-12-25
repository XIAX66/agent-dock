import { crc32 } from 'node:zlib';
import WebSocket from 'ws';
import { detectImageMagic, formatMediaBytes, MAX_AVATAR_IMAGE_BYTES } from '../media.js';
import type { LarkAvatarCredentials } from '../types.js';
import { CookieJar } from './auth.js';
import { generateAccessKey, generateLongRequestId, generateRequestId } from './ids.js';
import {
  decodeBatchCopyMessages,
  decodeChatsResponse,
  decodeChattersResponse,
  decodeCompleteFileUploadResponse,
  decodeCreateFileUploadResponse,
  decodeDeleteReactionResponse,
  decodeFeedCardsResponse,
  decodeFrame,
  decodePacket,
  decodePullMessagesByIdsResponse,
  decodePullMessagesByPositionsResponse,
  decodePullSidsResponse,
  decodePushMessages,
  decodePutFileResponse,
  decodePutMessageResponse,
  decodePutReactionResponse,
  decodePutTransmitMessageResponse,
  decodeUploadFilePartResponse,
  encodeAckPacket,
  encodeCompleteFileUploadRequest,
  encodeCreateFileUploadRequest,
  encodeDeleteReactionRequest,
  encodeHeartbeatPacket,
  encodePacket,
  encodePullChatsRequest,
  encodePullChattersRequest,
  encodePullFeedCardsRequest,
  encodePullMessagesByIdsRequest,
  encodePullMessagesByPositionsRequest,
  encodePullSidsRequest,
  encodePutFileMessageRequest,
  encodePutImageMessageRequest,
  encodePutMessageRequest,
  encodePutReactionRequest,
  encodePutTransmitMessageRequest,
  type LarkMention,
  type LarkChatInfo,
  type LarkChatterInfo,
  type LarkIncomingMessage
} from './proto.js';
import { getRegion } from './region.js';

type Fetch = typeof globalThis.fetch;

export interface LarkProtocolStatus {
  state: 'connected' | 'reconnecting' | 'expired';
  error?: string;
}

export type LarkProtocolConnectionState = 'stopped' | 'connecting' | 'connected' | 'reconnecting' | 'expired';

export interface LarkProtocolLookup {
  chats: Map<string, LarkChatInfo>;
  chatters: Map<string, LarkChatterInfo>;
}

export interface LarkAvailableChat extends LarkChatInfo {
  updateTime: number;
}

export interface LarkProtocolClientHandlers {
  onMessage(message: LarkIncomingMessage, meta?: { backfill?: boolean }): boolean | void | Promise<boolean | void>;
  onStatus(status: LarkProtocolStatus): void;
}

export interface LarkUploadedImage {
  imageKey: string;
}

export interface LarkUploadedFile {
  fileKey: string;
  fileName: string;
  fileSize: number;
  fileMime: string;
}

export interface LarkDownloadedImage {
  bytes: Uint8Array;
  contentType: string;
  extension: string;
  fileName?: string;
  size: number;
}

export interface LarkProtocolClientLike {
  start(handlers: LarkProtocolClientHandlers): void;
  stop(): void | Promise<void>;
  reconnect(): void;
  /** 返回客户端长连接循环是否仍在运行（未 stop 且未因凭据失效中止）。 */
  isRunning?(): boolean;
  /** 返回实时 WebSocket 协议连接状态，供服务层对账真实活性。 */
  connectionState?(): LarkProtocolConnectionState;
  sendText(input: {
    chatId: string;
    text: string;
    mentions?: LarkMention[];
    rootId?: string;
    parentId?: string;
    quote?: boolean;
    threadChat?: boolean;
    markdown?: boolean;
    quoteFooter?: string;
  }): Promise<{ messageId: string }>;
  uploadImage?(input: { bytes: Uint8Array; fileName: string; mimeType: string }): Promise<LarkUploadedImage>;
  downloadImage?(input: {
    chatId: string;
    messageId: string;
    imageKey: string;
    maxBytes?: number;
    timeoutMs?: number;
  }): Promise<LarkDownloadedImage>;
  uploadFile?(input: { bytes: Uint8Array; fileName: string; mimeType: string; partSize?: number }): Promise<LarkUploadedFile>;
  sendImage?(input: {
    chatId: string;
    imageKey: string;
    rootId?: string;
    parentId?: string;
    quote?: boolean;
    threadChat?: boolean;
  }): Promise<{ messageId: string }>;
  sendFile?(input: {
    chatId: string;
    fileKey: string;
    fileName: string;
    fileSize: number;
    fileMime?: string;
    rootId?: string;
    parentId?: string;
    quote?: boolean;
    threadChat?: boolean;
  }): Promise<{ messageId: string }>;
  forwardMessage?(input: {
    chatId: string;
    messageId: string;
    threadId?: string;
    cid?: string;
  }): Promise<{ messageId: string; threadId?: string }>;
  react?(messageId: string, type: string): Promise<{ count: number } | void>;
  deleteReaction?(messageId: string, type: string): Promise<{ count: number } | void>;
  lookup?(chatIds: string[], userIds: string[]): Promise<LarkProtocolLookup>;
  messagesByIds?(messageIds: string[]): Promise<LarkIncomingMessage[]>;
  listChats?(): Promise<LarkAvailableChat[]>;
  syncRecent?(sinceMs: number, options?: { backfill?: boolean }): Promise<number>;
  history?(chatId: string, beforePosition: number, limit: number): Promise<LarkIncomingMessage[]>;
}

export class LarkProtocolError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus?: number
  ) {
    super(message);
    this.name = 'LarkProtocolError';
  }
}

class TransientSecurityScanError extends Error {
  constructor(public readonly protocolError: LarkProtocolError) {
    super(protocolError.message);
    this.name = 'TransientSecurityScanError';
  }
}

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36';
const CMD_PUT_MESSAGE = 5;
const CMD_PUSH_MESSAGES = 6;
const CMD_PULL_MESSAGES = 8;
const CMD_PULL_MESSAGES_BY_POSITIONS = 43;
const CMD_PULL_CHATS = 64;
const CMD_PULL_CHATTERS = 46;
/** 飞书 Web 端 messages.PutTransmitMessageRequest 的真实 command（原样转发消息，含卡片）。 */
const CMD_PUT_TRANSMIT_MESSAGE = 51;
const CMD_PULL_FEED = 1000;
const CMD_PUSH_BATCH_COPY = 134;
const CMD_PUSH_SID = 6000;
const CMD_PULL_SIDS = 12001;
/** 飞书 Web 端 reactions.PutReactionRequest 的真实 command（不是 1011）。 */
const CMD_PUT_REACTION = 25;
/** 飞书 Web 端 reactions.DeleteReactionRequest 的真实 command（撤回表情回应）。 */
const CMD_DELETE_REACTION = 26;
const HEARTBEAT_MS = 30_000;
const FILE_UPLOAD_PART_SIZE = 4 * 1024 * 1024;
const FILE_UPLOAD_TIMEOUT_MS = 120_000;
const MEDIA_DOWNLOAD_TIMEOUT_MS = 30_000;
const MEDIA_SECURITY_SCAN_ERROR_CODE = 311121;
const DEFAULT_MEDIA_SCAN_RETRY_DELAYS_MS = [5_000, 15_000, 30_000];
const DEFAULT_MEDIA_SCAN_MAX_WAIT_MS = 60_000;
/** 触发消息经长连极速推达时，反应网关可能尚未同步消息索引（HTTP 400: message not found），用有界短退避越过短暂最终一致性窗口（#117）。 */
const DEFAULT_REACTION_RETRY_DELAYS_MS = [400, 800, 1_500];
const DEFAULT_REACTION_RETRY_MAX_WAIT_MS = 3_000;
const MEDIA_KEY_PATTERN = /^[\w\-.]{1,200}$/;
const MEDIA_ENTITY_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const TRUSTED_MEDIA_HOST_SUFFIXES = [
  '.feishucdn.com',
  '.larksuitecdn.com',
  '.feishu.cn',
  '.larksuite.com',
  '.larkoffice.com'
];
const FILE_UPLOAD_COMPLETE_CODES: Record<number, string> = {
  0: 'SUCCESS',
  1: 'MISSING_PART',
  2: 'CRC32_FAIL',
  3: 'FAIL'
};

const asBuffer = (data: WebSocket.RawData): Buffer => {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
};

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);

const toMillis = (value: number): number => {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value < 1_000_000_000_000 ? value * 1000 : value;
};

export interface LarkMediaDownloadRetryOptions {
  delaysMs?: number[];
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface LarkReactionRetryOptions {
  delaysMs?: number[];
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export const isRetryableReactionError = (error: unknown): boolean => {
  if (error instanceof LarkProtocolError) {
    if (error.code === 'LARK_GATEWAY_HTTP') {
      const status = error.httpStatus;
      if (status !== undefined && (status >= 500 || status === 429)) return true;
      if ((status === undefined || status === 400) && /message\s+not\s+found/i.test(error.message)) {
        return true;
      }
      return /HTTP\s+(429|5\d\d)\b/i.test(error.message);
    }
    if (error.code === 'LARK_GATEWAY_STATUS') {
      return /message\s+not\s+found/i.test(error.message);
    }
    return false;
  }
  // 网络抖动或单次请求超时（非协议业务拒收）允许在有界退避内重试。
  if (error instanceof Error) {
    return error.name === 'TimeoutError'
      || error.name === 'AbortError'
      || error.name === 'TypeError'
      || /fetch failed|timeout|timed out|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|network/i.test(error.message);
  }
  return false;
};

const defaultSleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

export class LarkProtocolClient implements LarkProtocolClientLike {
  private readonly credentials: LarkAvatarCredentials;
  private readonly fetcher: Fetch;
  private readonly jar: CookieJar;
  private readonly region;
  private readonly mediaScanRetry: {
    delaysMs: number[];
    maxWaitMs: number;
    sleep: (ms: number) => Promise<void>;
  };
  private readonly reactionRetry: {
    delaysMs: number[];
    maxWaitMs: number;
    sleep: (ms: number) => Promise<void>;
  };
  private handlers?: LarkProtocolClientHandlers;
  private ws?: WebSocket;
  private heartbeat?: NodeJS.Timeout;
  private sleepTimer?: NodeJS.Timeout;
  private sleepWake?: () => void;
  private running = false;
  private protocolState: LarkProtocolConnectionState = 'stopped';
  private retryDelay = 2_000;
  private lastStatus?: string;

  constructor(input: {
    credentials: LarkAvatarCredentials;
    fetcher?: Fetch;
    mediaDownloadRetry?: LarkMediaDownloadRetryOptions;
    reactionRetry?: LarkReactionRetryOptions;
  }) {
    this.credentials = input.credentials;
    this.fetcher = input.fetcher ?? fetch;
    this.jar = new CookieJar(input.credentials.cookies);
    this.region = getRegion(input.credentials.region);
    this.mediaScanRetry = {
      delaysMs: input.mediaDownloadRetry?.delaysMs ?? DEFAULT_MEDIA_SCAN_RETRY_DELAYS_MS,
      maxWaitMs: Math.max(0, input.mediaDownloadRetry?.maxWaitMs ?? DEFAULT_MEDIA_SCAN_MAX_WAIT_MS),
      sleep: input.mediaDownloadRetry?.sleep ?? defaultSleep
    };
    this.reactionRetry = {
      delaysMs: input.reactionRetry?.delaysMs ?? DEFAULT_REACTION_RETRY_DELAYS_MS,
      maxWaitMs: Math.max(0, input.reactionRetry?.maxWaitMs ?? DEFAULT_REACTION_RETRY_MAX_WAIT_MS),
      sleep: input.reactionRetry?.sleep ?? defaultSleep
    };
  }

  start(handlers: LarkProtocolClientHandlers): void {
    if (this.running) return;
    this.handlers = handlers;
    this.running = true;
    this.lastStatus = undefined;
    this.protocolState = 'connecting';
    void this.runLoop();
  }

  stop(): void {
    this.running = false;
    this.protocolState = 'stopped';
    this.clearHeartbeat();
    this.wakeSleep();
    const ws = this.ws;
    this.ws = undefined;
    if (ws) {
      try { ws.close(); } catch { /* already closed */ }
      try { ws.terminate(); } catch { /* already terminated */ }
    }
  }

  isRunning(): boolean {
    return this.running;
  }

  connectionState(): LarkProtocolConnectionState {
    if (!this.running) {
      return this.protocolState === 'expired' ? 'expired' : 'stopped';
    }
    if (this.ws?.readyState === WebSocket.OPEN) {
      return 'connected';
    }
    return this.protocolState === 'reconnecting' ? 'reconnecting' : 'connecting';
  }

  reconnect(): void {
    this.retryDelay = 2_000;
    this.wakeSleep();
    const ws = this.ws;
    if (ws) {
      try { ws.close(); } catch { /* already closed */ }
    }
  }

  private status(state: LarkProtocolStatus['state'], error?: string): void {
    this.protocolState = state;
    const signature = `${state}:${error ?? ''}`;
    if (signature === this.lastStatus) return;
    this.lastStatus = signature;
    this.handlers?.onStatus({ state, ...(error ? { error } : {}) });
  }

  private async runLoop(): Promise<void> {
    while (this.running) {
      try {
        const ws = await this.connectOnce();
        if (!this.running) {
          ws.close();
          break;
        }
        await this.waitForClose(ws);
        if (!this.running) break;
        this.status('reconnecting', 'WebSocket 已断开');
        this.retryDelay = 10_000;
      } catch (error) {
        if (!this.running) break;
        const message = errorMessage(error);
        if (error instanceof LarkProtocolError && error.code === 'LARK_TICKET_FAILED') {
          this.running = false;
          this.status('expired', message);
          break;
        }
        this.status('reconnecting', message);
      }
      await this.sleep(this.retryDelay);
      this.retryDelay = 10_000;
    }
  }

  private async connectOnce(): Promise<WebSocket> {
    const url = await this.buildWsUrl();
    return new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(url, {
        headers: { 'user-agent': USER_AGENT },
        handshakeTimeout: 15_000
      });
      let settled = false;
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      ws.once('open', () => {
        if (settled) return;
        settled = true;
        this.ws = ws;
        this.retryDelay = 10_000;
        this.status('connected');
        ws.on('message', data => {
          void this.handleRawFrame(asBuffer(data));
        });
        ws.on('error', error => {
          if (this.ws === ws) this.status('reconnecting', error.message);
        });
        ws.on('close', () => {
          if (this.ws === ws) this.ws = undefined;
          if (this.running) this.protocolState = 'reconnecting';
          this.clearHeartbeat();
        });
        this.startHeartbeat(ws);
        resolve(ws);
      });
      ws.once('error', error => fail(error));
      ws.once('close', () => fail(new Error('WebSocket closed before open')));
    });
  }

  private waitForClose(ws: WebSocket): Promise<void> {
    if (ws.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise(resolve => {
      ws.once('close', () => resolve());
    });
  }

  private async sleep(ms: number): Promise<void> {
    if (!this.running || ms <= 0) return;
    await new Promise<void>(resolve => {
      const done = () => {
        if (this.sleepTimer) {
          clearTimeout(this.sleepTimer);
          this.sleepTimer = undefined;
        }
        if (this.sleepWake === done) this.sleepWake = undefined;
        resolve();
      };
      this.sleepWake = done;
      this.sleepTimer = setTimeout(done, ms);
      this.sleepTimer.unref?.();
    });
  }

  private wakeSleep(): void {
    const wake = this.sleepWake;
    this.sleepWake = undefined;
    if (this.sleepTimer) {
      clearTimeout(this.sleepTimer);
      this.sleepTimer = undefined;
    }
    wake?.();
  }

  private startHeartbeat(ws: WebSocket): void {
    this.clearHeartbeat();
    this.heartbeat = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      try { ws.send(encodeHeartbeatPacket()); } catch { /* reconnect loop will handle it */ }
    }, HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  private clearHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
  }

  private async handleRawFrame(raw: Buffer): Promise<void> {
    let decoded;
    try {
      decoded = decodeFrame(raw);
    } catch {
      return;
    }
    if (!decoded.packet) return;
    const packet = decoded.packet;
    if (packet.sid) {
      const ws = this.ws;
      if (ws?.readyState === WebSocket.OPEN) {
        try { ws.send(encodeAckPacket(packet.sid)); } catch { /* ignore */ }
      }
    }
    const cmd = Number(packet.cmd ?? 0);
    try {
      if (cmd === CMD_PUSH_MESSAGES) {
        for (const message of decodePushMessages(packet.payload ?? Buffer.alloc(0))) {
          await this.handlers?.onMessage(message);
        }
      } else if (cmd === CMD_PUSH_SID) {
        const sids = [packet.sid, ...(packet.compactedSids ?? []).map(String)]
          .filter((sid): sid is string => Boolean(sid));
        if (sids.length) await this.pullSids([...new Set(sids)]);
      } else if (cmd === CMD_PUSH_BATCH_COPY) {
        await this.handleBatchCopy(packet.payload ?? Buffer.alloc(0));
      }
    } catch {
      // 单条推送解析失败不能打断长连接；下一条消息继续处理。
    }
  }

  private async handleBatchCopy(payload: Buffer): Promise<void> {
    const batch = decodeBatchCopyMessages(payload);
    const have = new Set(batch.messages.map(message => message.messageId));
    const missing = batch.ids.filter(id => !have.has(id));
    const pulled = missing.length ? await this.pullMessagesByIds(missing) : [];
    const messages = [...batch.messages, ...pulled]
      .filter(message => message.fromId)
      .sort((left, right) => left.position - right.position);
    for (const message of messages) await this.handlers?.onMessage(message);
  }

  private async pullSids(sids: string[]): Promise<void> {
    const payload = await this.gatewayRequest(CMD_PULL_SIDS, encodePullSidsRequest(sids));
    for (const packet of decodePullSidsResponse(payload)) {
      if (Number(packet.cmd ?? 0) !== CMD_PUSH_MESSAGES || !packet.payload?.length) continue;
      for (const message of decodePushMessages(packet.payload)) {
        await this.handlers?.onMessage(message);
      }
    }
  }

  private async pullMessagesByIds(messageIds: string[]): Promise<LarkIncomingMessage[]> {
    const payload = await this.gatewayRequest(CMD_PULL_MESSAGES, encodePullMessagesByIdsRequest(messageIds));
    return decodePullMessagesByIdsResponse(payload);
  }

  /** 只读：按消息 ID 批量取消息，用于把外部传入的 om_* / 消息 ID 解析成会话内的 root。 */
  async messagesByIds(messageIds: string[]): Promise<LarkIncomingMessage[]> {
    const ids = messageIds.map(id => id.trim()).filter(Boolean);
    if (!ids.length) return [];
    return this.pullMessagesByIds(ids);
  }

  async lookup(chatIds: string[], userIds: string[]): Promise<LarkProtocolLookup> {
    const [chats, chatters] = await Promise.all([
      chatIds.length
        ? this.gatewayRequest(CMD_PULL_CHATS, encodePullChatsRequest(chatIds))
          .then(decodeChatsResponse)
          .catch(() => [])
        : Promise.resolve([]),
      userIds.length
        ? this.gatewayRequest(CMD_PULL_CHATTERS, encodePullChattersRequest(userIds))
          .then(decodeChattersResponse)
          .catch(() => [])
        : Promise.resolve([])
    ]);
    return {
      chats: new Map(chats.map(chat => [chat.id, chat])),
      chatters: new Map(chatters.map(chatter => [chatter.id, chatter]))
    };
  }

  async syncRecent(sinceMs: number, options: { backfill?: boolean } = {}): Promise<number> {
    const cardsPayload = await this.gatewayRequest(CMD_PULL_FEED, encodePullFeedCardsRequest());
    const chatIds = [...new Set(
      decodeFeedCardsResponse(cardsPayload)
        .filter(card => card.type === 1 && card.id && (!sinceMs || !card.updateTime || toMillis(card.updateTime) >= sinceMs))
        .map(card => card.id)
    )].slice(0, 50);
    if (!chatIds.length) return 0;

    const chatsPayload = await this.gatewayRequest(CMD_PULL_CHATS, encodePullChatsRequest(chatIds));
    const chats = decodeChatsResponse(chatsPayload).filter(chat => chat.lastMessagePosition > 0).slice(0, 30);
    let delivered = 0;
    for (const chat of chats) {
      const last = chat.lastMessagePosition;
      const start = Math.max(1, last - 19);
      const positions = Array.from({ length: last - start + 1 }, (_, index) => start + index);
      if (!positions.length) continue;
      const payload = await this.gatewayRequest(
        CMD_PULL_MESSAGES_BY_POSITIONS,
        encodePullMessagesByPositionsRequest(chat.id, positions)
      );
      for (const message of decodePullMessagesByPositionsResponse(payload)) {
        const createdAt = toMillis(message.createTime);
        if (sinceMs > 0 && (!createdAt || createdAt < sinceMs)) continue;
        const created = await this.handlers?.onMessage(message, { backfill: options.backfill ?? true });
        if (created !== false) delivered++;
      }
    }
    return delivered;
  }

  async listChats(): Promise<LarkAvailableChat[]> {
    const cardsPayload = await this.gatewayRequest(CMD_PULL_FEED, encodePullFeedCardsRequest());
    const cards = decodeFeedCardsResponse(cardsPayload)
      .filter(card => card.type === 1 && card.id)
      .slice(0, 100);
    if (!cards.length) return [];
    const updateTimes = new Map(cards.map(card => [card.id, card.updateTime]));
    const chatsPayload = await this.gatewayRequest(
      CMD_PULL_CHATS,
      encodePullChatsRequest([...new Set(cards.map(card => card.id))])
    );
    return decodeChatsResponse(chatsPayload)
      .map(chat => ({ ...chat, updateTime: updateTimes.get(chat.id) ?? 0 }))
      .sort((left, right) => right.updateTime - left.updateTime);
  }

  async history(chatId: string, beforePosition: number, limit: number): Promise<LarkIncomingMessage[]> {
    const end = Math.max(0, Math.floor(beforePosition));
    const count = Math.min(50, Math.max(1, Math.floor(limit)));
    if (!chatId || end <= 0) return [];
    const start = Math.max(1, end - count + 1);
    const positions = Array.from({ length: end - start + 1 }, (_, index) => start + index);
    const payload = await this.gatewayRequest(
      CMD_PULL_MESSAGES_BY_POSITIONS,
      encodePullMessagesByPositionsRequest(chatId, positions)
    );
    return decodePullMessagesByPositionsResponse(payload)
      .sort((left, right) => left.position - right.position);
  }

  async sendText(input: {
    chatId: string;
    text: string;
    mentions?: LarkMention[];
    rootId?: string;
    parentId?: string;
    quote?: boolean;
    threadChat?: boolean;
    markdown?: boolean;
    quoteFooter?: string;
  }): Promise<{ messageId: string }> {
    const payload = encodePutMessageRequest(input);
    const content = await this.gatewayRequest(CMD_PUT_MESSAGE, payload);
    const messageId = decodePutMessageResponse(content);
    if (!messageId || messageId.startsWith('-')) {
      throw new LarkProtocolError('LARK_SEND_REJECTED', '飞书网关没有返回有效消息 ID，消息可能未发出');
    }
    return { messageId };
  }

  async uploadImage(input: { bytes: Uint8Array; fileName: string; mimeType: string }): Promise<LarkUploadedImage> {
    if (!input.bytes.byteLength) {
      throw new LarkProtocolError('LARK_MEDIA_UPLOAD_INVALID_INPUT', '不能上传空图片');
    }
    const form = new FormData();
    form.append('image', new Blob([new Uint8Array(input.bytes)], { type: input.mimeType || 'application/octet-stream' }), input.fileName || 'image.png');
    const raw = await this.fileHostPost('/api/image', '上传图片', { body: form });
    let key = '';
    try {
      key = decodePutFileResponse(raw).key;
    } catch (error) {
      throw new LarkProtocolError('LARK_MEDIA_UPLOAD_INVALID_RESPONSE', `上传图片响应解析失败：${errorMessage(error)}`);
    }
    if (!MEDIA_KEY_PATTERN.test(key)) {
      throw new LarkProtocolError('LARK_MEDIA_UPLOAD_INVALID_RESPONSE', '上传图片失败：飞书响应中缺少有效的 imageKey');
    }
    return { imageKey: key };
  }

  async downloadImage(input: {
    chatId: string;
    messageId: string;
    imageKey: string;
    maxBytes?: number;
    timeoutMs?: number;
  }): Promise<LarkDownloadedImage> {
    const chatId = input.chatId.trim();
    const messageId = input.messageId.trim();
    const imageKey = input.imageKey.trim();
    if (!MEDIA_ENTITY_ID_PATTERN.test(chatId)) {
      throw new LarkProtocolError('LARK_MEDIA_DOWNLOAD_INVALID_INPUT', '图片下载缺少有效的 chatId');
    }
    if (!MEDIA_ENTITY_ID_PATTERN.test(messageId)) {
      throw new LarkProtocolError('LARK_MEDIA_DOWNLOAD_INVALID_INPUT', '图片下载缺少有效的 messageId');
    }
    if (!MEDIA_KEY_PATTERN.test(imageKey) || imageKey.includes('..')) {
      throw new LarkProtocolError('LARK_MEDIA_DOWNLOAD_INVALID_INPUT', `图片下载的 imageKey 格式无效：${imageKey}`);
    }
    const maxBytes = Math.max(1, Math.floor(input.maxBytes ?? MAX_AVATAR_IMAGE_BYTES));
    const timeoutMs = Math.max(100, Math.floor(input.timeoutMs ?? MEDIA_DOWNLOAD_TIMEOUT_MS));

    const urls = imageKey.startsWith('v2_') || imageKey.startsWith('v3_')
      ? [`${this.region.fileHost}/static-resource/image/${encodeURIComponent(imageKey)}`]
      : [
          `${this.region.fileHost}/download/messages/${encodeURIComponent(messageId)}/keys/${encodeURIComponent(imageKey)}?chat_id=${encodeURIComponent(chatId)}`,
          `${this.region.fileHost}/uni_api/download/file?data=${encodeURIComponent(JSON.stringify({
            file_key: imageKey,
            src: {
              scene_type: 1,
              entity_id: messageId,
              auth_file_key: '',
              im_ext: { chat_id: chatId },
              ext: {}
            },
            ext: {}
          }))}`
        ];

    let lastNotFoundError: LarkProtocolError | undefined;
    for (let index = 0; index < urls.length; index += 1) {
      const targetUrl = urls[index]!;
      const result = await this.fetchProtectedMediaWithRetry(targetUrl, {
        maxBytes,
        timeoutMs,
        allowFallbackOnNotFound: index + 1 < urls.length
      });
      if ('fallbackError' in result) {
        lastNotFoundError = result.fallbackError;
        continue;
      }
      const detected = detectImageMagic(result.bytes);
      if (!detected) {
        throw new LarkProtocolError(
          'LARK_MEDIA_DOWNLOAD_UNSUPPORTED',
          '下载到的内容不是受支持的图片格式（仅支持 PNG、JPEG、GIF、WebP、BMP），可能返回了错误页或加密资源'
        );
      }
      return {
        bytes: result.bytes,
        contentType: detected.mimeType,
        extension: detected.extension,
        ...(result.fileName ? { fileName: result.fileName } : {}),
        size: result.bytes.byteLength
      };
    }

    throw lastNotFoundError ?? new LarkProtocolError('LARK_MEDIA_DOWNLOAD_NOT_FOUND', '图片资源不存在或已过期');
  }

  private async fetchProtectedMediaWithRetry(
    initialUrl: string,
    options: { maxBytes: number; timeoutMs: number; allowFallbackOnNotFound: boolean }
  ): Promise<{ bytes: Uint8Array; fileName?: string } | { fallbackError: LarkProtocolError }> {
    const { delaysMs, maxWaitMs, sleep } = this.mediaScanRetry;
    let totalWaitedMs = 0;
    let attempt = 0;
    while (true) {
      try {
        return await this.fetchProtectedMedia(initialUrl, options);
      } catch (error) {
        if (!(error instanceof TransientSecurityScanError)) throw error;
        const nextDelay = delaysMs[attempt];
        if (nextDelay === undefined || nextDelay <= 0 || totalWaitedMs + nextDelay > maxWaitMs) {
          throw error.protocolError;
        }
        attempt += 1;
        totalWaitedMs += nextDelay;
        await sleep(nextDelay);
      }
    }
  }

  private async fetchProtectedMedia(
    initialUrl: string,
    options: { maxBytes: number; timeoutMs: number; allowFallbackOnNotFound: boolean }
  ): Promise<{ bytes: Uint8Array; fileName?: string } | { fallbackError: LarkProtocolError }> {
    const initialOrigin = new URL(initialUrl).origin;
    let currentUrl = initialUrl;
    let sendCookie = true;

    for (let hop = 0; hop <= 2; hop += 1) {
      const headers: Record<string, string> = {
        origin: this.region.webOrigin,
        referer: `${this.region.webOrigin}/`,
        'user-agent': USER_AGENT,
        'x-source': 'web',
        'x-appid': this.credentials.webAppId || this.region.webAppId
      };
      if (sendCookie) headers.cookie = this.jar.header();

      let response: Response;
      try {
        response = await this.fetcher(currentUrl, {
          method: 'GET',
          headers,
          redirect: 'manual',
          signal: AbortSignal.timeout(options.timeoutMs)
        });
      } catch (error) {
        const isTimeout = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
        if (isTimeout) {
          throw new LarkProtocolError('LARK_MEDIA_DOWNLOAD_TIMEOUT', `图片下载超时（>${Math.round(options.timeoutMs / 1000)}s）`);
        }
        throw new LarkProtocolError('LARK_MEDIA_DOWNLOAD_NETWORK', `图片下载网络请求失败：${errorMessage(error)}`);
      }

      if (sendCookie) this.jar.absorb(response.headers);

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location')?.trim() ?? '';
        try { await response.body?.cancel(); } catch { /* ignore */ }
        if (!location || hop >= 2) {
          throw new LarkProtocolError('LARK_MEDIA_DOWNLOAD_REDIRECT', `图片下载重定向异常（HTTP ${response.status}）`);
        }
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          throw new LarkProtocolError('LARK_MEDIA_DOWNLOAD_REDIRECT', '图片下载返回了无效的重定向地址');
        }
        const host = nextUrl.hostname.toLowerCase();
        const trustedHost = nextUrl.protocol === 'https:' && (
          nextUrl.origin === initialOrigin
          || TRUSTED_MEDIA_HOST_SUFFIXES.some(suffix => host.endsWith(suffix))
        );
        if (!trustedHost) {
          throw new LarkProtocolError('LARK_MEDIA_DOWNLOAD_REDIRECT', `图片下载被重定向到不受信任的地址（${nextUrl.origin}）`);
        }
        sendCookie = nextUrl.origin === initialOrigin;
        currentUrl = nextUrl.toString();
        continue;
      }

      if (!response.ok) {
        const details = await this.readMediaErrorDetails(response);
        const { snippet } = details;
        if (details.isTransientSecurityScan) {
          const idPart = details.requestId ? `，requestId=${details.requestId}` : '';
          const msgPart = details.userMessage ? `：${details.userMessage}` : '';
          throw new TransientSecurityScanError(
            new LarkProtocolError(
              'LARK_MEDIA_DOWNLOAD_POLICY_BLOCKED',
              `图片下载受安全策略限制（HTTP ${response.status}，code=${MEDIA_SECURITY_SCAN_ERROR_CODE}${idPart}），资源可能仍在安全扫描中或被组织策略拦截，请稍后重试${msgPart}`
            )
          );
        }
        if (response.status === 401 || response.status === 403) {
          throw new LarkProtocolError(
            'LARK_MEDIA_DOWNLOAD_AUTH',
            `图片下载鉴权或权限不足（HTTP ${response.status}），飞书登录态可能已失效或当前账号无权访问该消息附件`
          );
        }
        if (response.status === 404 || response.status === 405) {
          const err = new LarkProtocolError(
            'LARK_MEDIA_DOWNLOAD_NOT_FOUND',
            `图片资源不可访问或已过期（HTTP ${response.status}${snippet ? `：${snippet}` : ''}）`
          );
          if (options.allowFallbackOnNotFound) return { fallbackError: err };
          throw err;
        }
        if (response.status === 410 || (response.status === 400 && /invalid token/i.test(snippet))) {
          throw new LarkProtocolError(
            'LARK_MEDIA_DOWNLOAD_NOT_FOUND',
            `图片资源不存在、已过期或已被撤回（HTTP ${response.status}${snippet ? `：${snippet}` : ''}）`
          );
        }
        throw new LarkProtocolError(
          'LARK_MEDIA_DOWNLOAD_HTTP',
          `图片下载失败：HTTP ${response.status}${snippet ? `：${snippet}` : ''}`
        );
      }

      const contentLengthHeader = response.headers.get('content-length');
      if (contentLengthHeader && /^\d+$/.test(contentLengthHeader.trim())) {
        const declared = Number(contentLengthHeader.trim());
        if (declared > options.maxBytes) {
          try { await response.body?.cancel(); } catch { /* ignore */ }
          throw new LarkProtocolError(
            'LARK_MEDIA_DOWNLOAD_TOO_LARGE',
            `图片大小超过限制（${formatMediaBytes(declared)} > ${formatMediaBytes(options.maxBytes)}）`
          );
        }
      }

      const bytes = await this.readBoundedBytes(response, options.maxBytes);
      if (!bytes.byteLength) {
        throw new LarkProtocolError('LARK_MEDIA_DOWNLOAD_EMPTY', '图片下载返回空内容');
      }
      const fileName = this.parseDispositionFileName(response.headers.get('content-disposition'));
      return { bytes, ...(fileName ? { fileName } : {}) };
    }

    throw new LarkProtocolError('LARK_MEDIA_DOWNLOAD_REDIRECT', '图片下载重定向次数过多');
  }

  private async readMediaErrorDetails(response: Response): Promise<{
    snippet: string;
    isTransientSecurityScan: boolean;
    requestId?: string;
    userMessage?: string;
  }> {
    const headerRequestId = response.headers.get('x-request-id')?.trim()
      || response.headers.get('x-tt-logid')?.trim()
      || undefined;
    try {
      const fullText = Buffer.from(await response.arrayBuffer())
        .subarray(0, 4096)
        .toString('utf8')
        .replace(/[\x00-\x08\x0b-\x1f]/g, '')
        .trim();
      const snippet = fullText.slice(0, 200);
      if (!fullText) {
        return { snippet: '', isTransientSecurityScan: false, ...(headerRequestId ? { requestId: headerRequestId } : {}) };
      }
      try {
        const parsed = JSON.parse(fullText) as Record<string, unknown>;
        const errObj = parsed.err && typeof parsed.err === 'object'
          ? (parsed.err as Record<string, unknown>)
          : parsed.error && typeof parsed.error === 'object'
            ? (parsed.error as Record<string, unknown>)
            : undefined;
        const outerCode = typeof parsed.code === 'number' ? parsed.code : undefined;
        const innerCode = typeof errObj?.code === 'number' ? errObj.code : undefined;
        const bodyRequestId = [
          parsed.request_id,
          parsed.requestId,
          parsed.log_id,
          parsed.logId,
          errObj?.request_id,
          errObj?.log_id
        ].find((v): v is string => typeof v === 'string' && v.trim().length > 0)?.trim();
        const userMessage = [
          errObj?.user_err_message,
          errObj?.message,
          parsed.msg,
          parsed.message
        ].find((v): v is string => typeof v === 'string' && v.trim().length > 0)?.trim();
        const requestId = headerRequestId || bodyRequestId;
        return {
          snippet,
          isTransientSecurityScan: innerCode === MEDIA_SECURITY_SCAN_ERROR_CODE || outerCode === MEDIA_SECURITY_SCAN_ERROR_CODE,
          ...(requestId ? { requestId } : {}),
          ...(userMessage ? { userMessage } : {})
        };
      } catch {
        return { snippet, isTransientSecurityScan: false, ...(headerRequestId ? { requestId: headerRequestId } : {}) };
      }
    } catch {
      return { snippet: '', isTransientSecurityScan: false, ...(headerRequestId ? { requestId: headerRequestId } : {}) };
    }
  }

  private async readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value?.byteLength) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new LarkProtocolError(
              'LARK_MEDIA_DOWNLOAD_TOO_LARGE',
              `图片大小超过限制（>${formatMediaBytes(maxBytes)}）`
            );
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      if (chunks.length === 1) return chunks[0]!;
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return merged;
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      throw new LarkProtocolError(
        'LARK_MEDIA_DOWNLOAD_TOO_LARGE',
        `图片大小超过限制（${formatMediaBytes(bytes.byteLength)} > ${formatMediaBytes(maxBytes)}）`
      );
    }
    return bytes;
  }

  private parseDispositionFileName(disposition: string | null): string | undefined {
    if (!disposition) return undefined;
    const match = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition);
    if (!match?.[1]) return undefined;
    try {
      return decodeURIComponent(match[1].trim());
    } catch {
      return match[1].trim();
    }
  }

  async uploadFile(input: { bytes: Uint8Array; fileName: string; mimeType: string; partSize?: number }): Promise<LarkUploadedFile> {
    const totalSize = input.bytes.byteLength;
    if (totalSize <= 0) {
      throw new LarkProtocolError('LARK_MEDIA_UPLOAD_INVALID_INPUT', '不能上传空文件');
    }
    const fileName = input.fileName.trim() || 'file';
    const fileMime = input.mimeType.trim();
    const partSize = Math.max(1, Math.floor(input.partSize ?? FILE_UPLOAD_PART_SIZE));

    const createdRaw = await this.fileHostPost('/upload/create', '创建文件上传', {
      contentType: 'application/x-protobuf',
      body: new Uint8Array(encodeCreateFileUploadRequest({ fileName, fileSize: totalSize, fileType: 1 }))
    });
    let created: { uploadId: string; isSwifted: boolean };
    try {
      created = decodeCreateFileUploadResponse(createdRaw);
    } catch (error) {
      throw new LarkProtocolError('LARK_MEDIA_UPLOAD_INVALID_RESPONSE', `创建文件上传响应解析失败：${errorMessage(error)}`);
    }
    if (!MEDIA_KEY_PATTERN.test(created.uploadId)) {
      throw new LarkProtocolError('LARK_MEDIA_UPLOAD_INVALID_RESPONSE', '创建文件上传失败：飞书响应中缺少有效的 uploadId');
    }

    const partToCrc32: Record<number, number> = {};
    if (!created.isSwifted) {
      let partId = 0;
      for (let offset = 0; offset < totalSize; offset += partSize) {
        partId += 1;
        const chunk = input.bytes.subarray(offset, Math.min(totalSize, offset + partSize));
        const partRaw = await this.fileHostPost(
          `/upload/part?upload_id=${encodeURIComponent(created.uploadId)}&part_id=${partId}`,
          `上传文件第 ${partId} 块`,
          {
            contentType: 'application/octet-stream',
            body: new Uint8Array(chunk)
          }
        );
        let part: { partId: number; crc32: number };
        try {
          part = decodeUploadFilePartResponse(partRaw);
        } catch (error) {
          throw new LarkProtocolError('LARK_MEDIA_UPLOAD_INVALID_RESPONSE', `上传文件第 ${partId} 块响应解析失败：${errorMessage(error)}`);
        }
        const expectedCrc = crc32(chunk) >>> 0;
        if (part.partId !== partId || part.crc32 !== expectedCrc) {
          throw new LarkProtocolError(
            'LARK_MEDIA_UPLOAD_CHECKSUM_MISMATCH',
            `上传文件第 ${partId} 块校验失败（期望 partId=${partId}, crc32=${expectedCrc}，收到 partId=${part.partId}, crc32=${part.crc32}）`
          );
        }
        partToCrc32[partId] = expectedCrc;
      }
    }

    const completedRaw = await this.fileHostPost('/upload/complete', '完成文件上传', {
      contentType: 'application/x-protobuf',
      body: new Uint8Array(encodeCompleteFileUploadRequest({
        uploadId: created.uploadId,
        fileType: 1,
        partToCrc32,
        fileName,
        ...(fileMime ? { mime: fileMime } : {})
      }))
    });
    let completed: { code: number; cryptoToken: string };
    try {
      completed = decodeCompleteFileUploadResponse(completedRaw);
    } catch (error) {
      throw new LarkProtocolError('LARK_MEDIA_UPLOAD_INVALID_RESPONSE', `完成文件上传响应解析失败：${errorMessage(error)}`);
    }
    if (completed.code !== 0) {
      const codeName = FILE_UPLOAD_COMPLETE_CODES[completed.code] ?? String(completed.code);
      throw new LarkProtocolError('LARK_MEDIA_UPLOAD_COMPLETE_FAILED', `完成文件上传失败：飞书返回 ${codeName}（code=${completed.code}）`);
    }

    return {
      fileKey: created.uploadId,
      fileName,
      fileSize: totalSize,
      fileMime
    };
  }

  async sendImage(input: {
    chatId: string;
    imageKey: string;
    rootId?: string;
    parentId?: string;
    quote?: boolean;
    threadChat?: boolean;
  }): Promise<{ messageId: string }> {
    const payload = encodePutImageMessageRequest(input);
    const content = await this.gatewayRequest(CMD_PUT_MESSAGE, payload);
    const messageId = decodePutMessageResponse(content);
    if (!messageId || messageId.startsWith('-')) {
      throw new LarkProtocolError('LARK_SEND_REJECTED', '飞书网关没有返回有效图片消息 ID，图片可能未发出');
    }
    return { messageId };
  }

  async sendFile(input: {
    chatId: string;
    fileKey: string;
    fileName: string;
    fileSize: number;
    fileMime?: string;
    rootId?: string;
    parentId?: string;
    quote?: boolean;
    threadChat?: boolean;
  }): Promise<{ messageId: string }> {
    const payload = encodePutFileMessageRequest(input);
    const content = await this.gatewayRequest(CMD_PUT_MESSAGE, payload);
    const messageId = decodePutMessageResponse(content);
    if (!messageId || messageId.startsWith('-')) {
      throw new LarkProtocolError('LARK_SEND_REJECTED', '飞书网关没有返回有效文件消息 ID，文件可能未发出');
    }
    return { messageId };
  }

  async forwardMessage(input: {
    chatId: string;
    messageId: string;
    threadId?: string;
    cid?: string;
  }): Promise<{ messageId: string; threadId?: string }> {
    const chatId = input.chatId.trim();
    const sourceMessageId = input.messageId.trim();
    const threadId = input.threadId?.trim();
    if (!chatId || !sourceMessageId) {
      throw new LarkProtocolError('LARK_FORWARD_INVALID_INPUT', '转发消息需要有效的目标 chatId 和源 messageId');
    }
    const payload = encodePutTransmitMessageRequest({
      chatId,
      messageId: sourceMessageId,
      ...(threadId ? { threadId } : {}),
      ...(input.cid?.trim() ? { cid: input.cid.trim() } : {})
    });
    const content = await this.gatewayRequest(CMD_PUT_TRANSMIT_MESSAGE, payload);
    const decoded = decodePutTransmitMessageResponse(content);

    if (threadId) {
      const directThread = decoded.threadMessages[threadId]
        ?? Object.values(decoded.threadMessages).find(info => !info.chatId || info.chatId === chatId)
        ?? Object.values(decoded.threadMessages)[0];
      if (directThread) {
        if (directThread.failed) {
          throw new LarkProtocolError('LARK_FORWARD_REJECTED', '飞书网关拒绝将卡片转发到目标话题，卡片未发出');
        }
        if (directThread.messageId && !directThread.messageId.startsWith('-')) {
          return { messageId: directThread.messageId, threadId };
        }
      }
      const fallbackMsg = decoded.messages[chatId] ?? Object.values(decoded.messages)[0];
      if (fallbackMsg?.id && !fallbackMsg.id.startsWith('-') && fallbackMsg.threadId === threadId) {
        return { messageId: fallbackMsg.id, threadId };
      }
      throw new LarkProtocolError('LARK_FORWARD_REJECTED', '飞书网关没有返回有效的话题转发消息 ID，卡片可能未发出');
    }

    const direct = decoded.messages[chatId] ?? Object.values(decoded.messages)[0];
    if (direct?.id && !direct.id.startsWith('-')) {
      return { messageId: direct.id };
    }
    const threadFallback = Object.values(decoded.threadMessages).find(info => !info.failed && info.messageId && !info.messageId.startsWith('-'));
    if (threadFallback) {
      return { messageId: threadFallback.messageId };
    }
    throw new LarkProtocolError('LARK_FORWARD_REJECTED', '飞书网关没有返回有效的转发消息 ID，卡片可能未发出');
  }

  private async fileHostPost(
    path: string,
    action: string,
    input: { contentType?: string; body: BodyInit }
  ): Promise<Buffer> {
    const headers: Record<string, string> = {
      origin: this.region.webOrigin,
      referer: `${this.region.webOrigin}/`,
      'user-agent': USER_AGENT,
      cookie: this.jar.header()
    };
    if (input.contentType) headers['content-type'] = input.contentType;
    let response: Response;
    try {
      response = await this.fetcher(`${this.region.fileHost}${path}`, {
        method: 'POST',
        headers,
        body: input.body,
        signal: AbortSignal.timeout(FILE_UPLOAD_TIMEOUT_MS)
      });
    } catch (error) {
      throw new LarkProtocolError('LARK_MEDIA_UPLOAD_NETWORK', `${action}请求失败：${errorMessage(error)}`);
    }
    this.jar.absorb(response.headers);
    const raw = Buffer.from(await response.arrayBuffer());
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new LarkProtocolError(
          'LARK_MEDIA_UPLOAD_AUTH',
          `${action}鉴权失败（HTTP ${response.status}），飞书登录态可能已失效，请重新登录`
        );
      }
      const detail = raw.toString('utf8').replace(/[\x00-\x08\x0b-\x1f]/g, '').trim().slice(0, 200);
      throw new LarkProtocolError(
        'LARK_MEDIA_UPLOAD_HTTP',
        `${action}失败：HTTP ${response.status}${detail ? `：${detail}` : ''}`
      );
    }
    return raw;
  }

  async react(messageId: string, type: string): Promise<{ count: number }> {
    if (!messageId || !type) return { count: 0 };
    const { delaysMs, maxWaitMs, sleep } = this.reactionRetry;
    let totalWaitedMs = 0;
    let attempt = 0;
    while (true) {
      try {
        const payload = await this.gatewayRequest(CMD_PUT_REACTION, encodePutReactionRequest(messageId, type));
        const response = payload.length ? decodePutReactionResponse(payload) : undefined;
        const count = Number(response?.count ?? 0);
        // 网关可能 HTTP 200 但实际没加上表情（旧实现 1011 命令就是这样静默失败）。
        // 只有明确返回 count > 0 才算成功，否则让调用方把这条记进失败诊断。
        if (!(count > 0)) {
          throw new LarkProtocolError('LARK_REACTION_NOT_APPLIED', '飞书网关未返回表情数量（count=0），表情可能没有加上');
        }
        return { count };
      } catch (error) {
        if (!isRetryableReactionError(error)) throw error;
        const nextDelay = delaysMs[attempt];
        if (nextDelay === undefined || nextDelay <= 0 || totalWaitedMs + nextDelay > maxWaitMs) {
          throw error;
        }
        attempt += 1;
        totalWaitedMs += nextDelay;
        await sleep(nextDelay);
      }
    }
  }

  async deleteReaction(messageId: string, type: string): Promise<{ count: number }> {
    if (!messageId || !type) return { count: 0 };
    const { delaysMs, maxWaitMs, sleep } = this.reactionRetry;
    let totalWaitedMs = 0;
    let attempt = 0;
    while (true) {
      try {
        const payload = await this.gatewayRequest(CMD_DELETE_REACTION, encodeDeleteReactionRequest(messageId, type));
        const response = payload.length ? decodeDeleteReactionResponse(payload) : undefined;
        const count = Number(response?.count ?? 0);
        return { count: Number.isFinite(count) && count >= 0 ? count : 0 };
      } catch (error) {
        if (!isRetryableReactionError(error)) throw error;
        const nextDelay = delaysMs[attempt];
        if (nextDelay === undefined || nextDelay <= 0 || totalWaitedMs + nextDelay > maxWaitMs) {
          throw error;
        }
        attempt += 1;
        totalWaitedMs += nextDelay;
        await sleep(nextDelay);
      }
    }
  }

  private async gatewayRequest(cmd: number, payload: Buffer): Promise<Buffer> {
    const packet = {
      payloadType: 1,
      cmd,
      cid: generateLongRequestId(),
      payload
    };
    const response = await this.fetcher(this.region.gatewayUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-protobuf',
        accept: '*/*',
        origin: this.region.webOrigin,
        referer: `${this.region.webOrigin}/`,
        'user-agent': USER_AGENT,
        'x-appid': this.credentials.webAppId || this.region.webAppId,
        'x-command': String(cmd),
        'x-command-version': '5.7.0',
        'x-lgw-os-type': '1',
        'x-lgw-terminal-type': '2',
        'x-source': 'web',
        'x-web-version': '3.9.32',
        'x-request-id': generateLongRequestId(),
        cookie: this.jar.header()
      },
      body: new Uint8Array(encodePacket(packet)),
      signal: AbortSignal.timeout(15_000)
    });
    this.jar.absorb(response.headers);
    if (!response.ok) {
      // 飞书网关把业务错误放在 HTTP 4xx 的 Packet.sid 里（例如 "message not found"）；
      // 不解析就会只剩一个 HTTP 状态码，用户看到的排障原因会丢失。
      const raw = Buffer.from(await response.arrayBuffer());
      let detail = '';
      try {
        const packet = decodePacket(raw);
        detail = packet.sid?.trim() || packet.payload?.toString('utf8').trim() || '';
      } catch {
        detail = raw.toString('utf8').trim().slice(0, 200);
      }
      throw new LarkProtocolError(
        'LARK_GATEWAY_HTTP',
        `飞书网关请求失败：HTTP ${response.status}${detail ? `：${detail}` : ''}`,
        response.status
      );
    }
    const raw = Buffer.from(await response.arrayBuffer());
    const decoded = decodePacket(raw);
    // HTTP 200 也可能带业务错误（status 非 0），不检查就会把失败当成功。
    if (typeof decoded.status === 'number' && decoded.status !== 0) {
      throw new LarkProtocolError(
        'LARK_GATEWAY_STATUS',
        `飞书网关返回错误（status ${decoded.status}）${decoded.sid?.trim() ? `：${decoded.sid.trim()}` : ''}`
      );
    }
    return decoded.payload ?? Buffer.alloc(0);
  }

  private async buildWsUrl(): Promise<string> {
    const { ticket, deviceId } = await this.getTicket();
    // ticket 接口会返回服务端分配的 device_id；它和本地保存的 deviceId 可能不同。
    // WS 网关要求 device_id 参数与 access_key 使用同一个（服务端）ID，否则 401。
    const accessKey = generateAccessKey(`2${this.credentials.appKey}${deviceId}f8a69f1719916z`);
    const params = new URLSearchParams({
      accept_encoding: 'gzip',
      sdk_version: '7.72.8',
      version_code: '7.72.8',
      type: 'sdk_main',
      platform: '',
      terminal_type: '2',
      device_model: '',
      lark_version: '7.72.0',
      net_status: '5',
      lark_env: 'online',
      request_id: generateRequestId(),
      aid: '1',
      fpid: '2',
      device_id: deviceId,
      access_key: accessKey,
      ticket
    });
    return `${this.region.wsUrl}?${params.toString()}`;
  }

  private async getTicket(): Promise<{ ticket: string; deviceId: string }> {
    const response = await this.fetcher(
      `${this.region.ticketUrl}?local_device_id=${encodeURIComponent(this.credentials.deviceId)}`,
      {
        headers: {
          'user-agent': USER_AGENT,
          cookie: this.jar.header()
        },
        signal: AbortSignal.timeout(10_000)
      }
    );
    this.jar.absorb(response.headers);
    let payload: Record<string, unknown> = {};
    try {
      payload = await response.json() as Record<string, unknown>;
    } catch {
      throw new LarkProtocolError('LARK_TICKET_FAILED', `获取 WebSocket ticket 失败：HTTP ${response.status}`);
    }
    const ticket = typeof payload.ticket === 'string' ? payload.ticket : '';
    if (!ticket) {
      const message = typeof payload.message === 'string' ? payload.message : `HTTP ${response.status}`;
      throw new LarkProtocolError('LARK_TICKET_FAILED', `飞书会话已失效：${message}`);
    }
    const deviceId = typeof payload.device_id === 'string' && payload.device_id ? payload.device_id : this.credentials.deviceId;
    return { ticket, deviceId };
  }
}
