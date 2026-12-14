import { createHash } from 'node:crypto';
import type { ConfigRepository } from '@agent-dock/agent-dock-shared';
import { collectLarkSecrets, toLarkBotAuthInput } from '../lark/auth.js';
import { readLarkConfigs, type StoredLarkConfig } from '../lark/config.js';
import {
  createLarkCardService,
  LarkServiceError,
  type LarkCardService,
  type LarkReceiveIdType
} from '../lark/service.js';
import type { LarkAvatarAccount, LarkRegionName } from './types.js';

/** 交互卡片 JSON 体积上限（256 KiB）；飞书平台自身上限更小，此处先拦住异常大文件。 */
export const MAX_AVATAR_CARD_BYTES = 256 * 1024;
export const MAX_CARD_IDEMPOTENCY_KEY_LENGTH = 128;

export const larkAvatarCardErrorCodes = [
  'CARD_INVALID_JSON',
  'CARD_INVALID_FORMAT',
  'CARD_INVALID_STRUCTURE',
  'CARD_TOO_LARGE',
  'CARD_FORWARD_DISABLED',
  'CARD_INCOMPATIBLE_OPTIONS',
  'CARD_QUOTE_REPLY_UNSUPPORTED',
  'CARD_THREAD_TARGET_UNRESOLVED',
  'CARD_BRIDGE_NOT_CONFIGURED',
  'CARD_BRIDGE_BOT_NOT_FOUND',
  'CARD_BRIDGE_BOT_AMBIGUOUS',
  'CARD_BRIDGE_INVALID_TARGET',
  'CARD_IDENTITY_MISMATCH',
  'CARD_IDENTITY_UNVERIFIABLE',
  'CARD_IDEMPOTENCY_CONFLICT',
  'CARD_STAGE_FAILED',
  'CARD_STAGE_NOT_VISIBLE',
  'CARD_FORWARD_FAILED'
] as const;

export type LarkAvatarCardErrorCode = (typeof larkAvatarCardErrorCodes)[number];

export interface LarkAvatarCardErrorOptions {
  statusCode?: number;
  hint?: string;
  stagedMessageId?: string;
  stagedOpenMessageId?: string;
  stagedChatId?: string;
  botAppId?: string;
  botName?: string;
  idempotencyKey?: string;
  upstreamCode?: unknown;
}

export class LarkAvatarCardError extends Error {
  readonly statusCode: number;
  readonly hint?: string;
  readonly stagedMessageId?: string;
  readonly stagedOpenMessageId?: string;
  readonly stagedChatId?: string;
  readonly botAppId?: string;
  readonly botName?: string;
  readonly idempotencyKey?: string;
  readonly upstreamCode?: unknown;

  constructor(
    readonly code: LarkAvatarCardErrorCode,
    message: string,
    options: LarkAvatarCardErrorOptions = {}
  ) {
    super(message);
    this.name = 'LarkAvatarCardError';
    this.statusCode = options.statusCode ?? larkAvatarCardHttpStatus(code);
    this.hint = options.hint;
    this.stagedMessageId = options.stagedMessageId;
    this.stagedOpenMessageId = options.stagedOpenMessageId;
    this.stagedChatId = options.stagedChatId;
    this.botAppId = options.botAppId;
    this.botName = options.botName;
    this.idempotencyKey = options.idempotencyKey;
    this.upstreamCode = options.upstreamCode;
  }

  toJSON(): {
    code: LarkAvatarCardErrorCode;
    message: string;
    hint?: string;
    stagedMessageId?: string;
    stagedOpenMessageId?: string;
    stagedChatId?: string;
    botAppId?: string;
    botName?: string;
    idempotencyKey?: string;
    upstreamCode?: unknown;
  } {
    return {
      code: this.code,
      message: this.message,
      ...(this.hint ? { hint: this.hint } : {}),
      ...(this.stagedMessageId ? { stagedMessageId: this.stagedMessageId } : {}),
      ...(this.stagedOpenMessageId ? { stagedOpenMessageId: this.stagedOpenMessageId } : {}),
      ...(this.stagedChatId ? { stagedChatId: this.stagedChatId } : {}),
      ...(this.botAppId ? { botAppId: this.botAppId } : {}),
      ...(this.botName ? { botName: this.botName } : {}),
      ...(this.idempotencyKey ? { idempotencyKey: this.idempotencyKey } : {}),
      ...(this.upstreamCode !== undefined ? { upstreamCode: this.upstreamCode } : {})
    };
  }
}

export const larkAvatarCardHttpStatus = (code: LarkAvatarCardErrorCode): number => {
  switch (code) {
    case 'CARD_INVALID_JSON':
    case 'CARD_INVALID_FORMAT':
    case 'CARD_INVALID_STRUCTURE':
    case 'CARD_FORWARD_DISABLED':
    case 'CARD_INCOMPATIBLE_OPTIONS':
    case 'CARD_QUOTE_REPLY_UNSUPPORTED':
    case 'CARD_BRIDGE_INVALID_TARGET':
      return 400;
    case 'CARD_BRIDGE_BOT_NOT_FOUND':
      return 404;
    case 'CARD_TOO_LARGE':
      return 413;
    case 'CARD_THREAD_TARGET_UNRESOLVED':
    case 'CARD_BRIDGE_NOT_CONFIGURED':
    case 'CARD_BRIDGE_BOT_AMBIGUOUS':
    case 'CARD_IDENTITY_MISMATCH':
    case 'CARD_IDENTITY_UNVERIFIABLE':
    case 'CARD_IDEMPOTENCY_CONFLICT':
      return 409;
    case 'CARD_STAGE_FAILED':
    case 'CARD_STAGE_NOT_VISIBLE':
    case 'CARD_FORWARD_FAILED':
      return 502;
  }
};

export type LarkAvatarCardSchema = '2.0' | '1.0' | 'template';

export interface ValidatedLarkAvatarCard {
  card: Record<string, unknown>;
  schema: LarkAvatarCardSchema;
  bytes: number;
  cardHash: string;
  /** 是否包含需要原机器人服务端回调处理的交互按钮/表单组件（URL 跳转按钮开箱即用）。 */
  hasInteractiveCallbacks: boolean;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const canonicalizeJson = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (!isPlainObject(value)) return value;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    const entry = value[key];
    if (entry !== undefined) sorted[key] = canonicalizeJson(entry);
  }
  return sorted;
};

export const hashLarkAvatarCard = (card: Record<string, unknown>): string =>
  createHash('sha256').update(JSON.stringify(canonicalizeJson(card))).digest('hex');

const INTERACTIVE_CALLBACK_TAGS = new Set([
  'form',
  'input',
  'select_static',
  'select_person',
  'multi_select_static',
  'multi_select_person',
  'date_picker',
  'picker_time',
  'picker_datetime',
  'overflow',
  'checker'
]);

const detectInteractiveCallbacks = (value: unknown, depth = 0): boolean => {
  if (depth > 32 || !value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(item => detectInteractiveCallbacks(item, depth + 1));
  const obj = value as Record<string, unknown>;
  const tag = typeof obj.tag === 'string' ? obj.tag.trim() : '';
  if (INTERACTIVE_CALLBACK_TAGS.has(tag)) return true;
  if (Array.isArray(obj.behaviors)) {
    for (const behavior of obj.behaviors) {
      if (isPlainObject(behavior)) {
        const type = typeof behavior.type === 'string' ? behavior.type.trim() : '';
        if (type === 'callback' || type === 'form_action') return true;
      }
    }
  }
  if (tag === 'button' && obj.value !== undefined && !obj.url && !obj.multi_url && !Array.isArray(obj.behaviors)) {
    return true;
  }
  for (const child of Object.values(obj)) {
    if (detectInteractiveCallbacks(child, depth + 1)) return true;
  }
  return false;
};

const validateElementsArray = (elements: unknown, pathLabel: string): void => {
  if (!Array.isArray(elements) || elements.length === 0) {
    throw new LarkAvatarCardError(
      'CARD_INVALID_STRUCTURE',
      `卡片 ${pathLabel} 必须是非空数组`,
      { hint: '请提供至少一个飞书卡片元素（例如 markdown、div、column_set 等）。' }
    );
  }
  for (let index = 0; index < elements.length; index++) {
    const item = elements[index];
    if (!isPlainObject(item) || typeof item.tag !== 'string' || !item.tag.trim()) {
      throw new LarkAvatarCardError(
        'CARD_INVALID_STRUCTURE',
        `卡片 ${pathLabel}[${index}] 必须是包含非空字符串 tag 的对象`
      );
    }
  }
};

/** 解析并检查卡片 JSON 字符串（用于 CLI `--card` / `--card-file`）。 */
export function parseLarkAvatarCardJson(raw: string): Record<string, unknown> {
  const cleaned = raw.replace(/^\uFEFF/, '').trim();
  if (!cleaned) {
    throw new LarkAvatarCardError('CARD_INVALID_JSON', '卡片 JSON 内容不能为空', {
      hint: '请传入合法的飞书交互卡片 JSON 对象（支持 Card JSON 2.0 或 1.0）。'
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (error) {
    throw new LarkAvatarCardError(
      'CARD_INVALID_JSON',
      `卡片 JSON 语法无效：${error instanceof Error ? error.message : String(error)}`,
      { hint: '请检查 JSON 引号、逗号与括号是否完整。' }
    );
  }
  if (!isPlainObject(parsed)) {
    throw new LarkAvatarCardError('CARD_INVALID_FORMAT', '卡片 JSON 顶层必须是对象（不能是数组、字符串或基本类型）');
  }
  return parsed;
}

/**
 * 校验飞书交互卡片结构（支持 Card JSON 2.0、Legacy 1.0 与 Template 卡片）。
 * 提前拦截非法结构、超大载荷与 `config.enable_forward = false`，避免发出无效的机器人私聊暂存卡。
 */
export function validateLarkAvatarCard(
  input: unknown,
  options: { maxBytes?: number } = {}
): ValidatedLarkAvatarCard {
  if (!isPlainObject(input)) {
    throw new LarkAvatarCardError('CARD_INVALID_FORMAT', 'card 必须是飞书交互卡片 JSON 对象');
  }
  const serialized = JSON.stringify(input);
  const bytes = Buffer.byteLength(serialized, 'utf8');
  const limit = options.maxBytes ?? MAX_AVATAR_CARD_BYTES;
  if (bytes > limit) {
    throw new LarkAvatarCardError(
      'CARD_TOO_LARGE',
      `卡片 JSON 体积过大（${bytes} 字节，上限 ${limit} 字节）`,
      { hint: '请精简卡片内容或将大文本改为外链。' }
    );
  }

  if (input.config !== undefined) {
    if (!isPlainObject(input.config)) {
      throw new LarkAvatarCardError('CARD_INVALID_STRUCTURE', '卡片 config 字段必须是 JSON 对象');
    }
    if (input.config.enable_forward === false) {
      throw new LarkAvatarCardError(
        'CARD_FORWARD_DISABLED',
        '卡片配置了 config.enable_forward = false，飞书会禁止转发该卡片',
        { hint: '请删除 config.enable_forward 或设为 true 后重试。' }
      );
    }
  }
  if (input.header !== undefined && !isPlainObject(input.header)) {
    throw new LarkAvatarCardError('CARD_INVALID_STRUCTURE', '卡片 header 字段必须是 JSON 对象');
  }

  let schema: LarkAvatarCardSchema;
  if (input.type === 'template') {
    if (!isPlainObject(input.data) || typeof input.data.template_id !== 'string' || !input.data.template_id.trim()) {
      throw new LarkAvatarCardError(
        'CARD_INVALID_STRUCTURE',
        '模板卡片（type: "template"）必须提供 data.template_id 字符串'
      );
    }
    schema = 'template';
  } else if (input.schema !== undefined) {
    if (input.schema !== '2.0' && input.schema !== '1.0') {
      throw new LarkAvatarCardError(
        'CARD_INVALID_STRUCTURE',
        `不支持的卡片 schema 版本：${String(input.schema)}（仅支持 "2.0" 或 "1.0"）`
      );
    }
    if (input.schema === '2.0') {
      if (!isPlainObject(input.body)) {
        const hint = Array.isArray(input.elements)
          ? 'Card JSON 2.0 必须把元素放在 body.elements 中，不能使用顶层 elements。'
          : 'Card JSON 2.0 必须包含 body: { elements: [...] }。';
        throw new LarkAvatarCardError('CARD_INVALID_STRUCTURE', 'Card JSON 2.0 缺少合法的 body 对象', { hint });
      }
      validateElementsArray(input.body.elements, 'body.elements');
      schema = '2.0';
    } else {
      validateLegacyCardElements(input);
      schema = '1.0';
    }
  } else if (isPlainObject(input.body) && input.body.elements !== undefined) {
    validateElementsArray(input.body.elements, 'body.elements');
    schema = '2.0';
  } else if (input.elements !== undefined || input.i18n_elements !== undefined) {
    validateLegacyCardElements(input);
    schema = '1.0';
  } else {
    throw new LarkAvatarCardError(
      'CARD_INVALID_STRUCTURE',
      '卡片 JSON 缺少内容结构：需要 Card JSON 2.0 的 body.elements、1.0 的 elements/i18n_elements 或 template 卡片的 data.template_id',
      { hint: '示例（2.0）：{"schema":"2.0","body":{"elements":[{"tag":"markdown","content":"Hello"}]}}' }
    );
  }

  return {
    card: input,
    schema,
    bytes,
    cardHash: hashLarkAvatarCard(input),
    hasInteractiveCallbacks: detectInteractiveCallbacks(input)
  };
}

function validateLegacyCardElements(input: Record<string, unknown>): void {
  if (input.elements !== undefined) {
    validateElementsArray(input.elements, 'elements');
    return;
  }
  if (isPlainObject(input.i18n_elements)) {
    const locales = Object.entries(input.i18n_elements);
    if (!locales.length) {
      throw new LarkAvatarCardError('CARD_INVALID_STRUCTURE', '卡片 i18n_elements 不能为空对象');
    }
    for (const [locale, elements] of locales) {
      validateElementsArray(elements, `i18n_elements.${locale}`);
    }
    return;
  }
  throw new LarkAvatarCardError('CARD_INVALID_STRUCTURE', 'Card JSON 1.0 必须包含非空 elements 或 i18n_elements');
}

export function validateCardIdempotencyKey(raw: string): string {
  const key = raw.trim();
  if (!key) {
    throw new LarkAvatarCardError('CARD_INCOMPATIBLE_OPTIONS', 'idempotencyKey 不能为空');
  }
  if (key.length > MAX_CARD_IDEMPOTENCY_KEY_LENGTH || /[\u0000-\u001f\u007f]/.test(key)) {
    throw new LarkAvatarCardError(
      'CARD_INCOMPATIBLE_OPTIONS',
      `idempotencyKey 长度不能超过 ${MAX_CARD_IDEMPOTENCY_KEY_LENGTH} 个字符，且不能包含控制字符`
    );
  }
  return key;
}

/** 飞书 OpenAPI `im/v1/messages` 的 `uuid` 字段上限 50 字符，超长时按 SHA-256 稳定折叠。 */
export function openApiStageUuid(idempotencyKey: string): string {
  if (idempotencyKey.length <= 50 && !/[\u0000-\u001f\u007f]/.test(idempotencyKey)) {
    return idempotencyKey;
  }
  return `avc_${createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 44)}`;
}

/** 清理错误文本中的敏感凭证（AppSecret / Bearer Token / Cookie / CSRF / Ticket）。 */
export function redactCardBridgeSecrets(
  text: string,
  secrets: readonly (string | undefined)[] = []
): string {
  let out = text;
  for (const secret of secrets) {
    const trimmed = secret?.trim();
    if (trimmed && trimmed.length >= 4) {
      out = out.split(trimmed).join('[redacted]');
    }
  }
  out = out
    .replace(/(app_secret["'\s:=]+)[^"',}\s]+/gi, '$1[redacted]')
    .replace(/(tenant_access_token["'\s:=]+)[^"',}\s]+/gi, '$1[redacted]')
    .replace(/(authorization["'\s:=]+bearer\s+)[^\s"',}]+/gi, '$1[redacted]')
    .replace(/(bearer\s+)[A-Za-z0-9._-]{8,}/gi, '$1[redacted]')
    .replace(/((?:^|[\s;,])(?:session|swp_csrf_token|passport_web_did|cookie)\s*[:=]\s*)[^;\s"',}]+/gi, '$1[redacted]')
    .replace(/(ticket["'\s:=]+)[^"',}&\s]+/gi, '$1[redacted]');
  return out;
}

export interface LarkAvatarBridgeBotInfo {
  appId: string;
  name: string;
  botOpenId?: string;
}

export interface LarkAvatarBridgeTargetUser {
  receiveId: string;
  receiveIdType: Exclude<LarkReceiveIdType, 'chat_id'>;
  openId?: string;
  userId?: string;
  name?: string;
  emails?: string[];
  source: 'explicit_env' | 'allowed_user' | 'app_owner' | 'avatar_email';
}

export interface LarkAvatarBridgeVerifiedIdentity {
  bot: LarkAvatarBridgeBotInfo;
  targetUser: LarkAvatarBridgeTargetUser;
  matchedBy: 'email' | 'web_user_id' | 'user_id' | 'name' | 'avatar_email';
}

export interface LarkAvatarStagedCard {
  /** OpenAPI 返回的消息 ID（通常为 om_*）。 */
  openMessageId: string;
  /** OpenAPI 返回的机器人 1:1 私聊 chat_id（通常为 oc_*）。 */
  openChatId?: string;
  /** 若已知 Web 网关内部数字 messageId（如沙箱桥或直返数字 ID），可直接转发。 */
  webMessageId?: string;
  bot: LarkAvatarBridgeBotInfo;
  targetUser: LarkAvatarBridgeTargetUser;
}

export interface LarkAvatarCardBridge {
  /**
   * 在不发送任何消息的前提下，校验配置好的机器人与当前登录的飞书替身是否为同一人，
   * 并确定机器人 1:1 私聊暂存目标。
   */
  verifyIdentity(input: {
    avatarAccount: LarkAvatarAccount;
    region: LarkRegionName;
    bot?: string;
    lookupWebUser?: (id: string) => Promise<{ id: string; name?: string; email?: string } | undefined>;
  }): Promise<LarkAvatarBridgeVerifiedIdentity>;

  /** 通过机器人向已校验通过的本人 1:1 私聊暂存卡片，返回 source message_id。 */
  stageCard(input: {
    card: Record<string, unknown>;
    avatarAccount: LarkAvatarAccount;
    region: LarkRegionName;
    bot?: string;
    idempotencyKey?: string;
    verified: LarkAvatarBridgeVerifiedIdentity;
  }): Promise<LarkAvatarStagedCard>;
}

export interface CreateLarkAvatarCardBridgeOptions {
  config?: ConfigRepository;
  env?: NodeJS.ProcessEnv;
  fetcher?: typeof globalThis.fetch;
  /** 测试用：注入自定义 StoredLarkConfig 列表，跳过数据库读取。 */
  loadConfigs?: () => Promise<StoredLarkConfig[]>;
  /** 测试用：替换 LarkCardService 构造器。 */
  createCardService?: (input: { appId: string; appSecret?: string; baseUrl: string }) => Pick<
    LarkCardService,
    'sendInteractiveCard' | 'getBotInfo' | 'getAppOwner' | 'getUserIdentity' | 'resolveUserOpenIdByEmail'
  >;
}

interface ResolvedBridgeBot {
  appId: string;
  appSecret?: string;
  name: string;
  baseUrl: string;
  stored?: StoredLarkConfig;
}

interface CandidateIdentity {
  openId?: string;
  userId?: string;
  webUserId?: string;
  name?: string;
  emails: string[];
}

const normalizeName = (value: string | undefined): string =>
  (value ?? '').trim().normalize('NFKC').toLocaleLowerCase();

const normalizeEmail = (value: string | undefined): string =>
  (value ?? '').trim().toLowerCase();

const isOpaqueIdLabel = (value: string | undefined): boolean => {
  const trimmed = (value ?? '').trim();
  return !trimmed || /^ou_[A-Za-z0-9_-]+$/.test(trimmed) || /^on_[A-Za-z0-9_-]+$/.test(trimmed);
};

const defaultOpenApiBaseUrl = (region: LarkRegionName, env: NodeJS.ProcessEnv): string => {
  const explicit = env.LARK_OPEN_API_BASE_URL?.trim();
  if (explicit) return explicit.replace(/\/$/, '');
  return region === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
};

const isLarkCardSchemaRejection = (error: LarkServiceError): boolean => {
  const code = Number(error.details?.upstreamCode);
  if (!Number.isFinite(code)) return false;
  return code === 230025 || code === 230028 || code === 230099 || (code >= 200600 && code < 201000);
};

export function createLarkAvatarCardBridge(options: CreateLarkAvatarCardBridgeOptions = {}): LarkAvatarCardBridge {
  const env = options.env ?? process.env;
  const fetcher = options.fetcher ?? globalThis.fetch;

  const resolveBot = async (region: LarkRegionName, selector?: string): Promise<ResolvedBridgeBot> => {
    const configs = options.loadConfigs
      ? await options.loadConfigs()
      : options.config
        ? await readLarkConfigs(options.config)
        : [];
    const baseUrl = defaultOpenApiBaseUrl(region, env);
    const trimmedSelector = selector?.trim();

    if (trimmedSelector) {
      const exactApp = configs.find(item => item.appId === trimmedSelector);
      if (exactApp) {
        return {
          appId: exactApp.appId,
          appSecret: exactApp.appSecret,
          name: exactApp.name?.trim() || exactApp.appId,
          baseUrl,
          stored: exactApp
        };
      }
      const byName = configs.filter(item => (item.name?.trim() || item.appId) === trimmedSelector);
      if (byName.length > 1) {
        throw new LarkAvatarCardError(
          'CARD_BRIDGE_BOT_AMBIGUOUS',
          `机器人名称「${trimmedSelector}」匹配到多个配置：${byName.map(item => item.appId).join('、')}`,
          { hint: '请改用 --bot <cli_xxx> 指定唯一的 App ID。' }
        );
      }
      if (byName.length === 1) {
        const picked = byName[0]!;
        return {
          appId: picked.appId,
          appSecret: picked.appSecret,
          name: picked.name?.trim() || picked.appId,
          baseUrl,
          stored: picked
        };
      }
      if (env.LARK_APP_ID?.trim() === trimmedSelector && env.LARK_APP_SECRET?.trim()) {
        return {
          appId: trimmedSelector,
          appSecret: env.LARK_APP_SECRET.trim(),
          name: trimmedSelector,
          baseUrl
        };
      }
      const configuredList = configs.length
        ? configs.map(item => `${item.name?.trim() || item.appId} (${item.appId})`).join('、')
        : '（无已保存机器人）';
      throw new LarkAvatarCardError(
        'CARD_BRIDGE_BOT_NOT_FOUND',
        `找不到名为或 appId 为「${trimmedSelector}」的桥接机器人`,
        { hint: `已配置机器人：${configuredList}。` }
      );
    }

    const first = configs[0];
    if (first) {
      return {
        appId: first.appId,
        appSecret: first.appSecret,
        name: first.name?.trim() || first.appId,
        baseUrl,
        stored: first
      };
    }

    const envAppId = env.LARK_APP_ID?.trim();
    const envAppSecret = env.LARK_APP_SECRET?.trim();
    if (envAppId && envAppSecret) {
      return { appId: envAppId, appSecret: envAppSecret, name: envAppId, baseUrl };
    }
    throw new LarkAvatarCardError(
      'CARD_BRIDGE_NOT_CONFIGURED',
      '未配置用于交互卡片桥接的飞书机器人凭证',
      {
        hint: envAppId && !envAppSecret
          ? `已设置 LARK_APP_ID=${envAppId} 但缺少 LARK_APP_SECRET；请补齐环境变量或在 AgentDock 设置页保存飞书机器人。`
          : '请先在 AgentDock 设置页配置飞书机器人，或设置 LARK_APP_ID / LARK_APP_SECRET 环境变量。'
      }
    );
  };

  const buildService = (bot: ResolvedBridgeBot) => {
    if (options.createCardService) {
      return options.createCardService({ appId: bot.appId, appSecret: bot.appSecret, baseUrl: bot.baseUrl });
    }
    return createLarkCardService(
      env,
      fetcher,
      bot.stored
        ? toLarkBotAuthInput(bot.stored, bot.baseUrl)
        : { appId: bot.appId, appSecret: bot.appSecret, baseUrl: bot.baseUrl }
    );
  };

  const enrichCandidate = async (
    service: ReturnType<typeof buildService>,
    initial: {
      receiveId: string;
      receiveIdType: Exclude<LarkReceiveIdType, 'chat_id'>;
      openId?: string;
      userId?: string;
      name?: string;
      emails?: string[];
    },
    lookupWebUser?: (id: string) => Promise<{ id: string; name?: string; email?: string } | undefined>
  ): Promise<CandidateIdentity> => {
    const emails = new Set<string>((initial.emails ?? []).map(normalizeEmail).filter(Boolean));
    let openId = initial.openId?.trim() || (initial.receiveIdType === 'open_id' ? initial.receiveId : undefined);
    let userId = initial.userId?.trim() || (initial.receiveIdType === 'user_id' ? initial.receiveId : undefined);
    let webUserId: string | undefined;
    let name = initial.name?.trim() || undefined;

    if (initial.receiveIdType === 'email') {
      emails.add(normalizeEmail(initial.receiveId));
      if (!openId) {
        try {
          openId = await service.resolveUserOpenIdByEmail(initial.receiveId);
        } catch {
          // 缺少 contact:user.id:readonly 权限时跳过，不影响邮箱比对。
        }
      }
    }

    const contactLookupId = openId ?? (initial.receiveIdType !== 'email' ? initial.receiveId : undefined);
    const contactLookupType: 'open_id' | 'union_id' | 'user_id' = openId
      ? 'open_id'
      : initial.receiveIdType === 'union_id'
        ? 'union_id'
        : 'user_id';
    if (contactLookupId) {
      try {
        const info = await service.getUserIdentity(contactLookupId, contactLookupType);
        if (info.openId) openId = info.openId;
        if (info.userId) userId = info.userId;
        if (info.name) name = info.name;
        for (const email of info.emails) emails.add(normalizeEmail(email));
      } catch {
        // 通讯录字段受权限范围限制时继续尝试 Web 网关反查。
      }
    }

    if (lookupWebUser) {
      const webProbeIds = [...new Set([openId, userId].filter((value): value is string => Boolean(value?.trim())))];
      for (const probeId of webProbeIds) {
        try {
          const chatter = await lookupWebUser(probeId);
          if (chatter?.id && /^\d+$/.test(chatter.id)) {
            webUserId = chatter.id;
            if (chatter.name && (!name || isOpaqueIdLabel(name))) name = chatter.name;
            if (chatter.email) emails.add(normalizeEmail(chatter.email));
            break;
          }
        } catch {
          // Web 网关反查不可用时退回其余字段核验。
        }
      }
    }

    return {
      ...(openId ? { openId } : {}),
      ...(userId ? { userId } : {}),
      ...(webUserId ? { webUserId } : {}),
      ...(name ? { name } : {}),
      emails: [...emails]
    };
  };

  const compareIdentity = (
    avatar: LarkAvatarAccount,
    candidate: CandidateIdentity
  ): { matched: true; matchedBy: 'email' | 'web_user_id' | 'user_id' | 'name' } | { matched: false; unverifiable?: boolean; reason: string } => {
    const avatarUserId = avatar.userId.trim();
    const avatarEmail = normalizeEmail(avatar.email);
    const avatarName = normalizeName(avatar.name);

    // 1. Web 内部数字 userId 是最强身份锚点：一旦拿到且不一致，直接判不匹配。
    if (candidate.webUserId) {
      if (candidate.webUserId === avatarUserId) {
        return { matched: true, matchedBy: 'web_user_id' };
      }
      return {
        matched: false,
        reason: `机器人目标用户 Web ID（${candidate.webUserId}）与当前飞书替身账号（${avatarUserId}）不一致`
      };
    }

    // 2. 邮箱强匹配：两边都有邮箱时必须有交集，绝不用同名覆盖不同邮箱。
    if (avatarEmail && candidate.emails.length > 0) {
      if (candidate.emails.includes(avatarEmail)) {
        return { matched: true, matchedBy: 'email' };
      }
      return {
        matched: false,
        reason: `机器人目标用户邮箱（${candidate.emails.join(', ')}）与当前飞书替身邮箱（${avatarEmail}）不一致`
      };
    }

    // 3. user_id 直接一致。
    if (candidate.userId && candidate.userId === avatarUserId) {
      return { matched: true, matchedBy: 'user_id' };
    }

    // 4. 姓名核验（排除裸 ou_* 占位名）。
    const candidateName = normalizeName(candidate.name);
    if (avatarName && candidateName && !isOpaqueIdLabel(avatar.name) && !isOpaqueIdLabel(candidate.name)) {
      if (avatarName === candidateName) {
        return { matched: true, matchedBy: 'name' };
      }
      return {
        matched: false,
        reason: `机器人目标用户（${candidate.name}）与当前飞书替身用户（${avatar.name}）不一致`
      };
    }

    return {
      matched: false,
      unverifiable: true,
      reason: '未能从飞书通讯录或 Web 网关拿到足够的邮箱/姓名/ID 字段以核验身份一致'
    };
  };

  return {
    async verifyIdentity({ avatarAccount, region, bot: botSelector, lookupWebUser }) {
      const resolved = await resolveBot(region, botSelector);
      const service = buildService(resolved);

      let botOpenId: string | undefined;
      let botName = resolved.name;
      try {
        const info = await service.getBotInfo();
        botOpenId = info.openId;
        if (info.appName?.trim()) botName = info.appName.trim();
      } catch {
        // getBotInfo 仅用于补充机器人显示名/openId；失败不阻断，后续实际发卡时再处理鉴权问题。
      }
      const botInfo: LarkAvatarBridgeBotInfo = {
        appId: resolved.appId,
        name: botName,
        ...(botOpenId ? { botOpenId } : {})
      };

      const avatarEmail = normalizeEmail(avatarAccount.email);

      // 路径 1：显式环境变量 LARK_RECEIVE_ID（不能指向群聊 oc_*）。
      const explicitReceiveId = env.LARK_RECEIVE_ID?.trim();
      if (explicitReceiveId) {
        const rawType = env.LARK_RECEIVE_ID_TYPE?.trim();
        const inferredType: LarkReceiveIdType = (rawType === 'open_id' || rawType === 'union_id' || rawType === 'user_id' || rawType === 'email' || rawType === 'chat_id')
          ? rawType
          : explicitReceiveId.startsWith('oc_')
            ? 'chat_id'
            : explicitReceiveId.includes('@')
              ? 'email'
              : 'open_id';
        if (inferredType === 'chat_id' || explicitReceiveId.startsWith('oc_')) {
          throw new LarkAvatarCardError(
            'CARD_BRIDGE_INVALID_TARGET',
            'LARK_RECEIVE_ID 指向群聊（oc_*），不能作为交互卡片私聊暂存目标',
            {
              botAppId: botInfo.appId,
              botName: botInfo.name,
              hint: '交互卡片必须先由机器人发往当前登录用户的 1:1 私聊再转发，绝不直接以机器人身份发往目标群。'
            }
          );
        }
        const candidate = await enrichCandidate(
          service,
          { receiveId: explicitReceiveId, receiveIdType: inferredType },
          lookupWebUser
        );
        const verdict = compareIdentity(avatarAccount, candidate);
        if (!verdict.matched) {
          throw new LarkAvatarCardError(
            verdict.unverifiable ? 'CARD_IDENTITY_UNVERIFIABLE' : 'CARD_IDENTITY_MISMATCH',
            `机器人配置的私聊目标与当前飞书替身账号不匹配：${verdict.reason}`,
            {
              botAppId: botInfo.appId,
              botName: botInfo.name,
              hint: '请确认 LARK_RECEIVE_ID 指向当前已登录的飞书替身本人账号，或取消不匹配的 LARK_RECEIVE_ID。'
            }
          );
        }
        return {
          bot: botInfo,
          targetUser: {
            receiveId: candidate.openId ?? explicitReceiveId,
            receiveIdType: candidate.openId ? 'open_id' : inferredType,
            ...(candidate.openId ? { openId: candidate.openId } : {}),
            ...(candidate.userId ? { userId: candidate.userId } : {}),
            ...(candidate.name ? { name: candidate.name } : {}),
            ...(candidate.emails.length ? { emails: candidate.emails } : {}),
            source: 'explicit_env'
          },
          matchedBy: verdict.matchedBy
        };
      }

      // 路径 2：已保存机器人配置里的 allowedUsers / allowedEmails。
      const allowedUsers = resolved.stored?.allowedUsers ?? [];
      const allowedEmails = (resolved.stored?.allowedEmails ?? []).map(normalizeEmail).filter(Boolean);
      if (allowedUsers.length > 0 || allowedEmails.length > 0) {
        let lastMismatchReason = '';
        for (const user of allowedUsers) {
          const candidate = await enrichCandidate(
            service,
            { receiveId: user.openId, receiveIdType: 'open_id', openId: user.openId, name: user.name },
            lookupWebUser
          );
          const verdict = compareIdentity(avatarAccount, candidate);
          if (verdict.matched) {
            return {
              bot: botInfo,
              targetUser: {
                receiveId: candidate.openId ?? user.openId,
                receiveIdType: 'open_id',
                openId: candidate.openId ?? user.openId,
                ...(candidate.userId ? { userId: candidate.userId } : {}),
                ...(candidate.name ? { name: candidate.name } : {}),
                ...(candidate.emails.length ? { emails: candidate.emails } : {}),
                source: 'allowed_user'
              },
              matchedBy: verdict.matchedBy
            };
          }
          lastMismatchReason = verdict.reason;
        }
        if (avatarEmail && allowedEmails.includes(avatarEmail)) {
          let resolvedOpenId: string | undefined;
          try {
            resolvedOpenId = await service.resolveUserOpenIdByEmail(avatarEmail);
          } catch {
            // 缺少 batch_get_id 权限时直接使用 receive_id_type=email 发送私聊。
          }
          return {
            bot: botInfo,
            targetUser: {
              receiveId: resolvedOpenId ?? avatarEmail,
              receiveIdType: resolvedOpenId ? 'open_id' : 'email',
              ...(resolvedOpenId ? { openId: resolvedOpenId } : {}),
              emails: [avatarEmail],
              name: avatarAccount.name,
              source: 'allowed_user'
            },
            matchedBy: 'email'
          };
        }
        throw new LarkAvatarCardError(
          'CARD_IDENTITY_MISMATCH',
          `机器人「${botInfo.name}」的允许用户列表与当前飞书替身账号（${avatarAccount.name}）不匹配${lastMismatchReason ? `：${lastMismatchReason}` : ''}`,
          {
            botAppId: botInfo.appId,
            botName: botInfo.name,
            hint: '请将当前替身账号加入该机器人的允许用户/邮箱配置，或使用 --bot 选择匹配的机器人。'
          }
        );
      }

      // 路径 3：开放机器人（未设 LARK_RECEIVE_ID / allowedUsers）→ 优先核验应用所有者，其次用替身本人邮箱解析。
      let ownerMismatchReason: string | undefined;
      try {
        const owner = await service.getAppOwner();
        if (owner.openId) {
          const candidate = await enrichCandidate(
            service,
            { receiveId: owner.openId, receiveIdType: 'open_id', openId: owner.openId },
            lookupWebUser
          );
          const verdict = compareIdentity(avatarAccount, candidate);
          if (verdict.matched) {
            return {
              bot: botInfo,
              targetUser: {
                receiveId: owner.openId,
                receiveIdType: 'open_id',
                openId: owner.openId,
                ...(candidate.userId ? { userId: candidate.userId } : {}),
                ...(candidate.name ? { name: candidate.name } : {}),
                ...(candidate.emails.length ? { emails: candidate.emails } : {}),
                source: 'app_owner'
              },
              matchedBy: verdict.matchedBy
            };
          }
          if (!verdict.unverifiable) ownerMismatchReason = verdict.reason;
        }
      } catch {
        // 缺少 application:application:self_manage 等应用元信息权限时跳过，改用邮箱路径。
      }

      if (avatarEmail) {
        let resolvedOpenId: string | undefined;
        try {
          resolvedOpenId = await service.resolveUserOpenIdByEmail(avatarEmail);
        } catch {
          // 缺少 batch_get_id 权限时回退到 receive_id_type=email（邮箱来自替身本人已登录会话）。
        }
        if (resolvedOpenId) {
          const candidate = await enrichCandidate(
            service,
            { receiveId: resolvedOpenId, receiveIdType: 'open_id', openId: resolvedOpenId, emails: [avatarEmail] },
            lookupWebUser
          );
          const verdict = compareIdentity(avatarAccount, candidate);
          if (!verdict.matched) {
            throw new LarkAvatarCardError(
              'CARD_IDENTITY_MISMATCH',
              `按邮箱解析出的机器人用户与当前飞书替身账号不一致：${verdict.reason}`,
              {
                botAppId: botInfo.appId,
                botName: botInfo.name,
                hint: '请确认机器人所属租户与当前飞书替身登录账号属于同一租户与本人账号。'
              }
            );
          }
          return {
            bot: botInfo,
            targetUser: {
              receiveId: resolvedOpenId,
              receiveIdType: 'open_id',
              openId: resolvedOpenId,
              ...(candidate.userId ? { userId: candidate.userId } : {}),
              ...(candidate.name ? { name: candidate.name } : {}),
              emails: candidate.emails.length ? candidate.emails : [avatarEmail],
              source: 'avatar_email'
            },
            matchedBy: verdict.matchedBy
          };
        }
        return {
          bot: botInfo,
          targetUser: {
            receiveId: avatarEmail,
            receiveIdType: 'email',
            emails: [avatarEmail],
            name: avatarAccount.name,
            source: 'avatar_email'
          },
          matchedBy: 'avatar_email'
        };
      }

      if (ownerMismatchReason) {
        throw new LarkAvatarCardError(
          'CARD_IDENTITY_MISMATCH',
          `机器人「${botInfo.name}」的所有者与当前飞书替身账号不一致：${ownerMismatchReason}`,
          {
            botAppId: botInfo.appId,
            botName: botInfo.name,
            hint: '请切换与当前替身一致的机器人，或在机器人允许用户配置 / LARK_RECEIVE_ID 中指定当前本人账号。'
          }
        );
      }

      throw new LarkAvatarCardError(
        'CARD_IDENTITY_UNVERIFIABLE',
        `无法确认机器人「${botInfo.name}」的私聊目标用户与当前飞书替身账号（${avatarAccount.name}）为同一人`,
        {
          botAppId: botInfo.appId,
          botName: botInfo.name,
          hint: '请确保替身账号包含邮箱，或在机器人设置中配置当前用户的 open_id / 邮箱，或设置 LARK_RECEIVE_ID。'
        }
      );
    },

    async stageCard({ card, region, bot: botSelector, idempotencyKey, verified }) {
      const resolved = await resolveBot(region, botSelector ?? verified.bot.appId);
      const service = buildService(resolved);
      const secrets = collectLarkSecrets(resolved.stored ?? { appSecret: resolved.appSecret });
      try {
        const sent = await service.sendInteractiveCard({
          receiveId: verified.targetUser.receiveId,
          receiveIdType: verified.targetUser.receiveIdType,
          card,
          ...(idempotencyKey ? { idempotencyKey: openApiStageUuid(idempotencyKey) } : {})
        });
        return {
          openMessageId: sent.messageId,
          ...(sent.chatId ? { openChatId: sent.chatId } : {}),
          ...(/^\d+$/.test(sent.messageId) ? { webMessageId: sent.messageId } : {}),
          bot: verified.bot,
          targetUser: verified.targetUser
        };
      } catch (error) {
        if (error instanceof LarkAvatarCardError) throw error;
        const rawMessage = error instanceof Error ? error.message : String(error);
        const safeMessage = redactCardBridgeSecrets(rawMessage, secrets);
        const upstreamCode = error instanceof LarkServiceError ? error.details?.upstreamCode : undefined;
        const schemaRejected = error instanceof LarkServiceError && isLarkCardSchemaRejection(error);
        const hint = schemaRejected
          ? '飞书拒绝了该交互卡片 JSON；请核对 Card JSON 2.0/1.0 语法与字段是否符合飞书规范。'
          : /10003|10014|app_secret|tenant_access_token/i.test(rawMessage)
            ? `请检查机器人 ${resolved.appId} 的 App ID / App Secret 配置。`
            : /230002|230013|99991672|permission|scope/i.test(rawMessage)
              ? '请确认机器人具备 im:message:send_as_bot 权限，且当前用户位于机器人可用范围内。'
              : '请确认机器人可用且能向当前登录用户发送 1:1 私聊消息。';
        throw new LarkAvatarCardError(
          'CARD_STAGE_FAILED',
          `机器人向本人私聊暂存交互卡片失败：${safeMessage}`,
          {
            statusCode: schemaRejected ? 400 : 502,
            botAppId: verified.bot.appId,
            botName: verified.bot.name,
            ...(idempotencyKey ? { idempotencyKey } : {}),
            ...(upstreamCode !== undefined ? { upstreamCode } : {}),
            hint
          }
        );
      }
    }
  };
}
