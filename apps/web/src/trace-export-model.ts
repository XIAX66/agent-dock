import type { Locale } from '@agent-dock/agent-dock-shared';
import type { Session, Task } from './api';
import { bi } from './i18n';
import { buildSessionApiUrl } from './nodes/node-routing';
import { busyStates } from './session-states';

export type TraceExportScope = 'session' | 'task';
export type TraceExportFormat = 'md' | 'json';
export type TraceExportLang = 'zh' | 'en';

export const TRACE_REDACTION_RULE_IDS = ['tokens', 'headers', 'urls', 'fields'] as const;
export type TraceRedactionRuleId = (typeof TRACE_REDACTION_RULE_IDS)[number];

export const TRACE_IMAGE_EXTRA_REDACTION_RULE_IDS = ['paths', 'ips'] as const;
export type TraceImageExtraRedactionRuleId = (typeof TRACE_IMAGE_EXTRA_REDACTION_RULE_IDS)[number];

export const TRACE_IMAGE_REDACTION_RULE_IDS = [
  ...TRACE_REDACTION_RULE_IDS,
  ...TRACE_IMAGE_EXTRA_REDACTION_RULE_IDS
] as const;
export type TraceImageRedactionRuleId = (typeof TRACE_IMAGE_REDACTION_RULE_IDS)[number];

export const CLIENT_REDACTED_VALUE = '[REDACTED]';
export const CLIENT_REDACTED_PRIVATE_KEY = '[REDACTED_PRIVATE_KEY]';
export const CLIENT_REDACTED_PATH = '[REDACTED_PATH]';
export const CLIENT_REDACTED_IP = '[REDACTED_IP]';

export interface TraceRedactionRuleSpec {
  id: TraceRedactionRuleId;
  title: string;
  description: string;
  before: string;
  after: string;
}

export const ACTIVE_TASK_STATUSES = new Set(['queued', 'running']);

export function localeToTraceLang(locale: Locale): TraceExportLang {
  return locale === 'en-US' ? 'en' : 'zh';
}

export function getTraceRedactionRuleSpecs(locale: Locale): TraceRedactionRuleSpec[] {
  return [
    {
      id: 'tokens',
      title: bi('访问令牌与 API Key', 'Access Tokens & API Keys', locale),
      description: bi(
        '替换 Bearer / Basic、v1.*、sk-*、ghp_*、飞书 t-/u-/cli_secret 与 JWT',
        'Replaces Bearer / Basic, v1.*, sk-*, ghp_*, Lark t-/u-/cli_secret & JWTs',
        locale
      ),
      before: 'Bearer sk-proj-9xK2…',
      after: 'Bearer [REDACTED]'
    },
    {
      id: 'headers',
      title: bi('请求头与 Cookie', 'Auth Headers & Cookies', locale),
      description: bi(
        '替换 Authorization、Cookie、Set-Cookie、X-API-Key 与 curl -b/-u 凭据',
        'Replaces Authorization, Cookie, Set-Cookie, X-API-Key & curl -b/-u credentials',
        locale
      ),
      before: 'Cookie: agentdock_web=abc…',
      after: 'Cookie: [REDACTED]'
    },
    {
      id: 'urls',
      title: bi('带凭证 URL 与私钥', 'Credentialed URLs & Private Keys', locale),
      description: bi(
        '替换 ?t= / ?token= / ?access_token=、user:pass@host 与 PEM 私钥块',
        'Replaces ?t= / ?token= / ?access_token=, user:pass@host & PEM private keys',
        locale
      ),
      before: 'https://u:pw@host?t=xyz',
      after: 'https://[REDACTED]@host?t=[REDACTED]'
    },
    {
      id: 'fields',
      title: bi('敏感字段与配置密钥', 'Sensitive Fields & Configured Secrets', locale),
      description: bi(
        '递归替换提示词、工具入参/输出、报错中的 *secret*/*password*/*token* 与本机密钥',
        'Recursively masks *secret*/*password*/*token* across prompts, tool I/O, errors & local keys',
        locale
      ),
      before: 'LARK_APP_SECRET=sec_98a7…',
      after: 'LARK_APP_SECRET=[REDACTED]'
    }
  ];
}

export function normalizeSelectedRedactionRules(
  rules: readonly TraceRedactionRuleId[]
): TraceRedactionRuleId[] {
  const set = new Set(rules);
  return TRACE_REDACTION_RULE_IDS.filter(id => set.has(id));
}

export function toggleTraceRedactionRule(
  selected: readonly TraceRedactionRuleId[],
  ruleId: TraceRedactionRuleId
): TraceRedactionRuleId[] {
  const set = new Set(selected);
  if (set.has(ruleId)) set.delete(ruleId);
  else set.add(ruleId);
  return TRACE_REDACTION_RULE_IDS.filter(id => set.has(id));
}

export function buildTraceExportUrl(input: {
  sessionId: string;
  scope?: TraceExportScope;
  taskId?: string;
  format: TraceExportFormat;
  lang: TraceExportLang;
  redact?: boolean;
  redactRules?: readonly TraceRedactionRuleId[];
}): string {
  const scope = input.scope ?? 'session';
  const params = new URLSearchParams({
    scope,
    format: input.format,
    lang: input.lang
  });
  if (scope === 'task' && input.taskId) {
    params.set('taskId', input.taskId);
  }
  if (input.redact === false) {
    params.set('redact', 'false');
  } else if (input.redactRules !== undefined) {
    const normalized = normalizeSelectedRedactionRules(input.redactRules);
    if (normalized.length === 0) {
      params.set('redact', 'false');
    } else if (normalized.length < TRACE_REDACTION_RULE_IDS.length) {
      params.set('redactRules', normalized.join(','));
    }
  }
  return buildSessionApiUrl(input.sessionId, `/trace/export?${params.toString()}`);
}

export function parseContentDispositionFilename(header: string | null | undefined, fallback: string): string {
  if (!header) return fallback;
  const starMatch = header.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
  if (starMatch?.[1]) {
    try {
      const decoded = decodeURIComponent(starMatch[1].trim());
      if (decoded) return decoded;
    } catch { /* fall through */ }
  }
  const quotedMatch = header.match(/filename\s*=\s*"([^"]+)"/i);
  if (quotedMatch?.[1]?.trim()) return quotedMatch[1].trim();
  const bareMatch = header.match(/filename\s*=\s*([^;\s]+)/i);
  if (bareMatch?.[1]?.trim()) return bareMatch[1].trim();
  return fallback;
}

export function isSessionTraceInProgress(
  session: Pick<Session, 'state'>,
  tasks: readonly Pick<Task, 'status'>[] = []
): boolean {
  return busyStates.has(session.state) || tasks.some(item => ACTIVE_TASK_STATUSES.has(item.status));
}

export function fallbackTraceFilename(input: {
  sessionId: string;
  format: TraceExportFormat;
  redacted?: boolean;
}): string {
  const ext = input.format === 'json' ? 'json' : 'md';
  const safeSession = input.sessionId.replace(/[^a-zA-Z0-9._-]+/g, '_');
  const rawSuffix = input.redacted === false ? '-raw' : '';
  return `agent-dock-trace-${safeSession}${rawSuffix}.${ext}`;
}

/* ============================================================================
 * 客户端文本自动脱敏（复用服务端 TRACE_REDACTION_RULE_IDS 4 类规则 + 扩展 paths / ips）
 * 供「导出分享图」实时预览与导出使用，全链路纯前端零上传。
 * ============================================================================ */

const BENIGN_TOKEN_KEY_RE = /^(?:input|output|prompt|completion|thought|thinking|reasoning|cache_read|cache_write|cached|total|max|min|context|window|used|remaining|billed|gen|generated)_tokens?$|^tokens?$|^token_(?:count|usage|limit|budget|rate|speed|id|type|kind|index|offset|length|size|expires_at|ttl)$|^tokenizer$|^turn_count$|^has_.*$|^is_.*$|.*_(?:enabled|disabled|configured|masked|present|required|count|length|size|ttl|ms|at|type|kind|name|label|mode|format|status|version|id|ids)$/i;

const HEADER_SENSITIVE_KEY_EXACT = new Set([
  'authorization',
  'proxy_authorization',
  'cookie',
  'cookies',
  'set_cookie',
  'set_cookies',
  'x_api_key',
  'x_auth_token',
  'x_access_token',
  'x_session_token',
  'x_webhook_secret',
  'x_hub_signature',
  'x_hub_signature_256',
  'x_signature'
]);

const FIELD_SENSITIVE_KEY_EXACT = new Set([
  'password',
  'passwd',
  'pwd',
  'passphrase',
  'secret',
  'secrets',
  'app_secret',
  'client_secret',
  'cli_secret',
  'webhook_secret',
  'signing_secret',
  'session_secret',
  'master_secret',
  'encrypt_key',
  'encryption_key',
  'signing_key',
  'private_key',
  'api_key',
  'apikey',
  'access_key',
  'secret_key',
  'secret_access_key',
  'auth_key',
  'bearer',
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'auth_token',
  'session_token',
  'private_token',
  'verification_token',
  'csrf_token',
  'xsrf_token',
  'bearer_token',
  'tenant_access_token',
  'app_access_token',
  'user_access_token',
  'agentdock_web',
  'agentdock_web_session',
  'agentdock_group_tools_token',
  'credential',
  'credentials'
]);

const HEADER_SENSITIVE_KEY_SUFFIX_RE = /(?:^|_)(?:authorization|cookie|cookies|set_cookie)$/i;
const FIELD_SENSITIVE_KEY_SUFFIX_RE = /(?:^|_)(?:secret|secrets|password|passwd|pwd|passphrase|credential|credentials|private_key|api_key|apikey|access_key|secret_key|secret_access_key|encrypt_key|encryption_key|signing_key|auth_key|app_secret|client_secret|cli_secret|webhook_secret|signing_secret|session_secret|master_secret|access_token|refresh_token|id_token|auth_token|session_token|private_token|verification_token|csrf_token|xsrf_token|bearer_token|tools_token|web_token|github_token|gh_token|npm_token|lark_token|feishu_token|bot_token|oauth_token|api_token|service_token|pat_token|tenant_access_token|app_access_token|user_access_token|token)$/i;
const CLIENT_AGENTDOCK_COOKIE_KEY_RE = /^agentdock_web(?:_session)?(?:_[0-9a-f]{6,16})?$/i;

function normalizeKeyForSensitivity(key: string): string {
  return key
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[\s.-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

function isSensitiveHeaderKey(key: string): boolean {
  if (!key) return false;
  const normalized = normalizeKeyForSensitivity(key);
  if (!normalized || BENIGN_TOKEN_KEY_RE.test(normalized)) return false;
  return HEADER_SENSITIVE_KEY_EXACT.has(normalized) || HEADER_SENSITIVE_KEY_SUFFIX_RE.test(normalized);
}

function isSensitiveFieldKey(key: string): boolean {
  if (!key) return false;
  const normalized = normalizeKeyForSensitivity(key);
  if (!normalized || BENIGN_TOKEN_KEY_RE.test(normalized)) return false;
  if (HEADER_SENSITIVE_KEY_EXACT.has(normalized) || HEADER_SENSITIVE_KEY_SUFFIX_RE.test(normalized)) return false;
  return FIELD_SENSITIVE_KEY_EXACT.has(normalized)
    || FIELD_SENSITIVE_KEY_SUFFIX_RE.test(normalized)
    || CLIENT_AGENTDOCK_COOKIE_KEY_RE.test(normalized);
}

const CLIENT_PRIVATE_KEY_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const CLIENT_URL_USERINFO_RE = /\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s@"'`<>]+)@/g;
const CLIENT_URL_SENSITIVE_PARAM_RE = /([?&#;]|&amp;)(t|token|access_token|refresh_token|id_token|auth_token|session_token|private_token|verification_token|api_key|apikey|api-key|access_key|secret_key|private_key|app_secret|client_secret|cli_secret|secret|password|passwd|pwd|sig|signature|auth|credential|credentials|x-amz-signature|x-amz-security-token|x-amz-credential|x-goog-signature|x-goog-credential|agentdock_web(?:_session)?(?:_[0-9a-f]{6,16})?)=([^&#\s"'`<>)\]},]*)/gi;

const CLIENT_AUTH_HEADER_RE = /(["'])(Authorization|Proxy-Authorization)\s*:\s*(?:(Bearer|Basic|Token|Digest|ApiKey|Bot)\s+)?([^"'\r\n]+)\1|(?<![A-Za-z0-9_-])(Authorization|Proxy-Authorization)\s*:\s*(?:(Bearer|Basic|Token|Digest|ApiKey|Bot)\s+)?(?!\[REDACTED(?:_PRIVATE_KEY|_PATH|_IP)?\])([^\s"'`,;}\]<>)]+)/gi;
const CLIENT_COOKIE_HEADER_RE = /(["'])(Cookie|Set-Cookie)\s*:\s*([^"'\r\n]+)\1|(?<![A-Za-z0-9_-])(Cookie|Set-Cookie)\s*:\s*(?!\[REDACTED(?:_PRIVATE_KEY|_PATH|_IP)?\])([^\r\n"']+?)(?=\r|\n|["'](?:\s*[,}\]])|["']|$)/gi;
const CLIENT_SENSITIVE_HEADER_RE = /(["'])(X-API-Key|Api-Key|X-Auth-Token|X-Access-Token|X-Session-Token|X-Webhook-Secret|X-Hub-Signature(?:-256)?|X-Signature)\s*:\s*([^"'\r\n]+)\1|(?<![A-Za-z0-9_-])(X-API-Key|Api-Key|X-Auth-Token|X-Access-Token|X-Session-Token|X-Webhook-Secret|X-Hub-Signature(?:-256)?|X-Signature)\s*:\s*(?!\[REDACTED(?:_PRIVATE_KEY|_PATH|_IP)?\])([^\r\n"'`\s,}\]]+)/gi;
const CLIENT_CURL_SENSITIVE_FLAG_RE = /(\s(?:--cookie|-b|--user|-u)(?:\s+|=))(["'])([^"'\r\n]+)\2|(\s(?:--cookie|-b|--user|-u)(?:\s+|=))(?!\[REDACTED(?:_PRIVATE_KEY|_PATH|_IP)?\])([^\s"'`\r\n]+)/g;
const CLIENT_AGENTDOCK_COOKIE_ASSIGN_RE = /\b(agentdock_web(?:_session)?(?:_[0-9a-f]{6,16})?)=((?!\[REDACTED(?:_PRIVATE_KEY|_PATH|_IP)?\])[^;\s"'`,}\])<>]+)/gi;

const CLIENT_BEARER_TOKEN_RE = /\b(Bearer)\s+(?!\[REDACTED(?:_PRIVATE_KEY|_PATH|_IP)?\])([^\s"'`,;}\]<>)]{4,})/gi;
const CLIENT_BASIC_TOKEN_RE = /\b(Basic)\s+(?!\[REDACTED(?:_PRIVATE_KEY|_PATH|_IP)?\])([A-Za-z0-9+/=]{12,}|[^\s"'`,;}\]<>)]+:[^\s"'`,;}\]<>)]+)/g;

const CLIENT_STANDALONE_TOKEN_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9_.-])v1\.[A-Za-z0-9_-]{12,}(?:\.[A-Za-z0-9_-]{6,})*/g,
  /(?<![A-Za-z0-9_-])(?:sk-(?:proj-|ant-|live-|test-)?|rk_(?:live|test)_|xai-)[A-Za-z0-9_-]{16,}/g,
  /(?<![A-Za-z0-9_-])(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})/g,
  /(?<![A-Za-z0-9_-])(?:glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{16,}|pypi-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{30,}|(?:AKIA|ASIA)[0-9A-Z]{16})(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_/-])(?:t|u)-[A-Za-z0-9_-]{16,}/g,
  /(?<![A-Za-z0-9_-])cli_secret[A-Za-z0-9_-]{4,}/gi,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{24,}/g
];

const CLIENT_INLINE_JSON_KV_RE = /("([A-Za-z0-9_.-]{2,64})"\s*:\s*")([^"\\\r\n]*(?:\\.[^"\\\r\n]*)*)(")/g;
const CLIENT_INLINE_EQ_QUOTED_RE = /(?<![A-Za-z0-9_.-])([A-Za-z_][A-Za-z0-9_.-]{1,63})(\s*=\s*)(["'])([^"'\r\n]+)\3/g;
const CLIENT_INLINE_EQ_BARE_RE = /(?<![A-Za-z0-9_.-])([A-Za-z_][A-Za-z0-9_.-]{1,63})(\s*=\s*)(?!\[REDACTED(?:_PRIVATE_KEY|_PATH|_IP)?\])([^\s"'`,;}\]<>]+)/g;
const CLIENT_INLINE_COLON_QUOTED_RE = /(?<![A-Za-z0-9_.-])([A-Za-z_][A-Za-z0-9_.-]{1,63})(\s*:\s*)(["'])([^"'\r\n]+)\3/g;
const CLIENT_INLINE_COLON_BARE_RE = /(?<![A-Za-z0-9_.-])([A-Za-z_][A-Za-z0-9_.-]{1,63})(\s*:\s*)(?!\[REDACTED(?:_PRIVATE_KEY|_PATH|_IP)?\])([^\s"'`,;}\]<>=]+)/g;

// Local filesystem paths (file:// URLs, macOS/Linux home & system dirs, Windows drive paths)
// Negative lookbehind avoids touching HTTP(S) URLs like `https://host/Users/123` or API routes `/api/...`.
const CLIENT_FILE_URL_PATH_RE = /\bfile:\/\/\/[^\s"'`<>()[\]{}]+/gi;
const CLIENT_UNIX_LOCAL_PATH_RE = /(?<![A-Za-z0-9_.:/-])\/(?:Users|home|root|private\/(?:tmp|var|etc)|var\/folders|opt|Volumes)\/[A-Za-z0-9._@~-]+(?:\/[^\s"'`<>()[\]{},;|]*)*/g;
const CLIENT_WINDOWS_LOCAL_PATH_RE = /(?<![A-Za-z0-9_.:/-])[A-Za-z]:\\(?:Users|Windows|ProgramData|Program Files(?: \(x86\))?|Work|Projects|dev|src|tmp|temp|home|AppData)[^\s"'`<>()[\]{},;|]*/gi;

// IPv4 (valid 0-255 octets, not part of version strings like v1.2.3.4 or 5-part dotted numbers)
const CLIENT_IPV4_RE = /(?<![A-Za-z0-9_.-])(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}(?![A-Za-z0-9_.-])/g;
// IPv6 (full 8-group forms, standard compressed forms with ≥2 colon segments, or loopback ::1; avoids timestamps & CSS ::pseudo)
const CLIENT_IPV6_RE = /(?<![A-Za-z0-9_:-])(?:(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){2,6}:(?:[0-9a-fA-F]{1,4}:){0,5}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,6}:(?:[0-9a-fA-F]{1,4}:){1,5}[0-9a-fA-F]{1,4}|(?:fe[89ab][0-9a-fA-F]|f[cd][0-9a-fA-F]{2}|[23][0-9a-fA-F]{3})::[0-9a-fA-F]{1,4}|::(?:1|(?:[0-9a-fA-F]{1,4}:){1,5}[0-9a-fA-F]{1,4}))(?![A-Za-z0-9_:-])/g;

function isAlreadyClientRedacted(value: string): boolean {
  const trimmed = value.trim();
  return (
    !trimmed
    || trimmed === CLIENT_REDACTED_VALUE
    || trimmed === CLIENT_REDACTED_PRIVATE_KEY
    || trimmed === CLIENT_REDACTED_PATH
    || trimmed === CLIENT_REDACTED_IP
    || trimmed === '***'
  );
}

export interface ClientTraceRedactorOptions {
  enabled?: boolean;
  rules?: readonly TraceImageRedactionRuleId[];
}

export interface ClientTraceRedactor {
  redactString(input: string): string;
  readonly enabled: boolean;
  readonly activeRules: readonly TraceImageRedactionRuleId[];
  readonly count: number;
  readonly countsByRule: Readonly<Partial<Record<TraceImageRedactionRuleId, number>>>;
}

export function createClientTraceRedactor(options: ClientTraceRedactorOptions = {}): ClientTraceRedactor {
  const activeRules: TraceImageRedactionRuleId[] = options.enabled === false
    ? []
    : options.rules === undefined
      ? [...TRACE_IMAGE_REDACTION_RULE_IDS]
      : TRACE_IMAGE_REDACTION_RULE_IDS.filter(rule => options.rules!.includes(rule));

  if (!activeRules.length) {
    return {
      redactString: input => input,
      enabled: false,
      activeRules: [],
      count: 0,
      countsByRule: {}
    };
  }

  const ruleSet = new Set<TraceImageRedactionRuleId>(activeRules);
  const hasTokens = ruleSet.has('tokens');
  const hasHeaders = ruleSet.has('headers');
  const hasUrls = ruleSet.has('urls');
  const hasFields = ruleSet.has('fields');
  const hasPaths = ruleSet.has('paths');
  const hasIps = ruleSet.has('ips');

  let count = 0;
  const countsByRule: Partial<Record<TraceImageRedactionRuleId, number>> = {};
  const bump = (rule: TraceImageRedactionRuleId, delta = 1) => {
    if (delta <= 0) return;
    count += delta;
    countsByRule[rule] = (countsByRule[rule] ?? 0) + delta;
  };

  const matchKeyRule = (key: string | undefined): TraceImageRedactionRuleId | undefined => {
    if (!key) return undefined;
    if (hasHeaders && isSensitiveHeaderKey(key)) return 'headers';
    if (hasFields && isSensitiveFieldKey(key)) return 'fields';
    return undefined;
  };

  const redactString = (input: string): string => {
    if (!input) return input;
    let text = input;

    if (hasUrls) {
      text = text.replace(CLIENT_PRIVATE_KEY_BLOCK_RE, () => {
        bump('urls');
        return CLIENT_REDACTED_PRIVATE_KEY;
      });
      text = text.replace(CLIENT_URL_USERINFO_RE, (full, scheme: string, userinfo: string) => {
        if (isAlreadyClientRedacted(userinfo)) return full;
        bump('urls');
        return `${scheme}${CLIENT_REDACTED_VALUE}@`;
      });
      text = text.replace(CLIENT_URL_SENSITIVE_PARAM_RE, (full, sep: string, name: string, val: string) => {
        if (isAlreadyClientRedacted(val)) return full;
        bump('urls');
        return `${sep}${name}=${CLIENT_REDACTED_VALUE}`;
      });
    }

    if (hasHeaders) {
      text = text.replace(
        CLIENT_AUTH_HEADER_RE,
        (
          full,
          quote: string | undefined,
          qHeader: string | undefined,
          qScheme: string | undefined,
          qValue: string | undefined,
          uHeader: string | undefined,
          uScheme: string | undefined,
          uValue: string | undefined
        ) => {
          if (quote && qHeader && qValue !== undefined) {
            if (isAlreadyClientRedacted(qValue)) return full;
            bump('headers');
            return `${quote}${qHeader}: ${qScheme ? `${qScheme} ` : ''}${CLIENT_REDACTED_VALUE}${quote}`;
          }
          if (uHeader && uValue !== undefined) {
            if (isAlreadyClientRedacted(uValue)) return full;
            bump('headers');
            return `${uHeader}: ${uScheme ? `${uScheme} ` : ''}${CLIENT_REDACTED_VALUE}`;
          }
          return full;
        }
      );

      text = text.replace(
        CLIENT_COOKIE_HEADER_RE,
        (
          full,
          quote: string | undefined,
          qHeader: string | undefined,
          qValue: string | undefined,
          uHeader: string | undefined,
          uValue: string | undefined
        ) => {
          if (quote && qHeader && qValue !== undefined) {
            if (isAlreadyClientRedacted(qValue)) return full;
            bump('headers');
            return `${quote}${qHeader}: ${CLIENT_REDACTED_VALUE}${quote}`;
          }
          if (uHeader && uValue !== undefined) {
            if (isAlreadyClientRedacted(uValue)) return full;
            bump('headers');
            return `${uHeader}: ${CLIENT_REDACTED_VALUE}`;
          }
          return full;
        }
      );

      text = text.replace(
        CLIENT_SENSITIVE_HEADER_RE,
        (
          full,
          quote: string | undefined,
          qHeader: string | undefined,
          qValue: string | undefined,
          uHeader: string | undefined,
          uValue: string | undefined
        ) => {
          if (quote && qHeader && qValue !== undefined) {
            if (isAlreadyClientRedacted(qValue)) return full;
            bump('headers');
            return `${quote}${qHeader}: ${CLIENT_REDACTED_VALUE}${quote}`;
          }
          if (uHeader && uValue !== undefined) {
            if (isAlreadyClientRedacted(uValue)) return full;
            bump('headers');
            return `${uHeader}: ${CLIENT_REDACTED_VALUE}`;
          }
          return full;
        }
      );

      text = text.replace(
        CLIENT_CURL_SENSITIVE_FLAG_RE,
        (
          full,
          qPrefix: string | undefined,
          quote: string | undefined,
          qValue: string | undefined,
          uPrefix: string | undefined,
          uValue: string | undefined
        ) => {
          if (qPrefix && quote && qValue !== undefined) {
            if (isAlreadyClientRedacted(qValue)) return full;
            bump('headers');
            return `${qPrefix}${quote}${CLIENT_REDACTED_VALUE}${quote}`;
          }
          if (uPrefix && uValue !== undefined) {
            if (isAlreadyClientRedacted(uValue)) return full;
            bump('headers');
            return `${uPrefix}${CLIENT_REDACTED_VALUE}`;
          }
          return full;
        }
      );

      text = text.replace(CLIENT_AGENTDOCK_COOKIE_ASSIGN_RE, (full, name: string, value: string) => {
        if (isAlreadyClientRedacted(value)) return full;
        bump('headers');
        return `${name}=${CLIENT_REDACTED_VALUE}`;
      });
    }

    if (hasTokens) {
      text = text.replace(CLIENT_BEARER_TOKEN_RE, (full, scheme: string, token: string) => {
        if (isAlreadyClientRedacted(token)) return full;
        bump('tokens');
        return `${scheme} ${CLIENT_REDACTED_VALUE}`;
      });
      text = text.replace(CLIENT_BASIC_TOKEN_RE, (full, scheme: string, token: string) => {
        if (isAlreadyClientRedacted(token)) return full;
        bump('tokens');
        return `${scheme} ${CLIENT_REDACTED_VALUE}`;
      });
      for (const pattern of CLIENT_STANDALONE_TOKEN_PATTERNS) {
        text = text.replace(pattern, match => {
          if (isAlreadyClientRedacted(match)) return match;
          bump('tokens');
          return CLIENT_REDACTED_VALUE;
        });
      }
    }

    if (hasFields || hasHeaders) {
      text = text.replace(CLIENT_INLINE_JSON_KV_RE, (full, prefix: string, key: string, value: string, suffix: string) => {
        const rule = matchKeyRule(key);
        if (!rule || isAlreadyClientRedacted(value)) return full;
        bump(rule);
        return `${prefix}${CLIENT_REDACTED_VALUE}${suffix}`;
      });

      const redactBareAssign = (full: string, key: string, sep: string, value: string) => {
        const rule = matchKeyRule(key);
        if (!rule || isAlreadyClientRedacted(value)) return full;
        if (
          value === '{' || value === '[' || value === 'null' || value === 'undefined' || value === 'true' || value === 'false'
          || /^(?:Bearer|Basic|Token|Digest|ApiKey|Bot)$/i.test(value)
        ) {
          return full;
        }
        bump(rule);
        return `${key}${sep}${CLIENT_REDACTED_VALUE}`;
      };
      const redactQuotedAssign = (full: string, key: string, sep: string, quote: string, value: string) => {
        const rule = matchKeyRule(key);
        if (!rule || isAlreadyClientRedacted(value)) return full;
        bump(rule);
        return `${key}${sep}${quote}${CLIENT_REDACTED_VALUE}${quote}`;
      };

      text = text.replace(CLIENT_INLINE_EQ_QUOTED_RE, redactQuotedAssign);
      text = text.replace(CLIENT_INLINE_EQ_BARE_RE, redactBareAssign);
      text = text.replace(CLIENT_INLINE_COLON_QUOTED_RE, redactQuotedAssign);
      text = text.replace(CLIENT_INLINE_COLON_BARE_RE, redactBareAssign);
    }

    if (hasPaths) {
      const replacePathMatch = (match: string): string => {
        if (match.includes(CLIENT_REDACTED_PATH)) return match;
        const trimmed = match.replace(/[.。，；：！？]+$/, '');
        const suffix = match.slice(trimmed.length);
        if (!trimmed) return match;
        bump('paths');
        return `${CLIENT_REDACTED_PATH}${suffix}`;
      };
      text = text.replace(CLIENT_FILE_URL_PATH_RE, replacePathMatch);
      text = text.replace(CLIENT_UNIX_LOCAL_PATH_RE, replacePathMatch);
      text = text.replace(CLIENT_WINDOWS_LOCAL_PATH_RE, replacePathMatch);
    }

    if (hasIps) {
      text = text.replace(CLIENT_IPV4_RE, () => {
        bump('ips');
        return CLIENT_REDACTED_IP;
      });
      text = text.replace(CLIENT_IPV6_RE, () => {
        bump('ips');
        return CLIENT_REDACTED_IP;
      });
    }

    return text;
  };

  return {
    redactString,
    enabled: true,
    activeRules,
    get count() {
      return count;
    },
    get countsByRule() {
      return { ...countsByRule };
    }
  };
}

export function redactTraceImageText(
  input: string,
  options: ClientTraceRedactorOptions = {}
): { text: string; count: number; countsByRule: Readonly<Partial<Record<TraceImageRedactionRuleId, number>>> } {
  const redactor = createClientTraceRedactor(options);
  const text = redactor.redactString(input);
  return { text, count: redactor.count, countsByRule: redactor.countsByRule };
}
