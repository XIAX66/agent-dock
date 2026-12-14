import type { ConfigRepository } from '@agent-dock/agent-dock-shared';
import { TRACE_REDACTION_RULE_IDS, type TraceRedactionRuleId } from './types.js';

export const REDACTED_VALUE = '[REDACTED]';
export const REDACTED_PRIVATE_KEY = '[REDACTED_PRIVATE_KEY]';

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
  'private_key_pem',
  'client_assertion',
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
const AGENTDOCK_COOKIE_KEY_RE = /^agentdock_web(?:_session)?(?:_[0-9a-f]{6,16})?$/i;

/**
 * Normalize camelCase / kebab-case / dot.case keys into lowercase snake_case
 * so both `appSecret`, `app-secret`, `LARK_APP_SECRET`, and `x-api-key` share one matcher.
 */
export function normalizeKeyForSensitivity(key: string): string {
  return key
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[\s.-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

export function isSensitiveHeaderKeyName(key: string): boolean {
  if (!key) return false;
  const normalized = normalizeKeyForSensitivity(key);
  if (!normalized || BENIGN_TOKEN_KEY_RE.test(normalized)) return false;
  return HEADER_SENSITIVE_KEY_EXACT.has(normalized) || HEADER_SENSITIVE_KEY_SUFFIX_RE.test(normalized);
}

export function isSensitiveFieldKeyName(key: string): boolean {
  if (!key) return false;
  const normalized = normalizeKeyForSensitivity(key);
  if (!normalized || BENIGN_TOKEN_KEY_RE.test(normalized)) return false;
  if (HEADER_SENSITIVE_KEY_EXACT.has(normalized) || HEADER_SENSITIVE_KEY_SUFFIX_RE.test(normalized)) return false;
  return FIELD_SENSITIVE_KEY_EXACT.has(normalized)
    || FIELD_SENSITIVE_KEY_SUFFIX_RE.test(normalized)
    || AGENTDOCK_COOKIE_KEY_RE.test(normalized);
}

export function isSensitiveKeyName(key: string): boolean {
  return isSensitiveHeaderKeyName(key) || isSensitiveFieldKeyName(key);
}

const PRIVATE_KEY_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

// URL userinfo: scheme://user:pass@host or scheme://token@host (never matches plain emails without ://).
const URL_USERINFO_RE = /\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s@"'`<>]+)@/g;

// Query / fragment sensitive parameters: ?t=..., &token=..., &access_token=..., #id_token=...
const URL_SENSITIVE_PARAM_RE = /([?&#;]|&amp;)(t|token|access_token|refresh_token|id_token|auth_token|session_token|private_token|verification_token|api_key|apikey|api-key|access_key|secret_key|private_key|app_secret|client_secret|cli_secret|secret|password|passwd|pwd|sig|signature|auth|credential|credentials|x-amz-signature|x-amz-security-token|x-amz-credential|x-goog-signature|x-goog-credential|agentdock_web(?:_session)?(?:_[0-9a-f]{6,16})?)=([^&#\s"'`<>)\]},]*)/gi;

// HTTP headers in raw text / curl commands.
// Combined alternation prevents quoted curl headers (`-H "Cookie: ..."`) from being re-matched by unquoted line patterns.
const AUTH_HEADER_RE = /(["'])(Authorization|Proxy-Authorization)\s*:\s*(?:(Bearer|Basic|Token|Digest|ApiKey|Bot)\s+)?([^"'\r\n]+)\1|(?<![A-Za-z0-9_-])(Authorization|Proxy-Authorization)\s*:\s*(?:(Bearer|Basic|Token|Digest|ApiKey|Bot)\s+)?(?!\[REDACTED(?:_PRIVATE_KEY)?\])([^\s"'`,;}\]<>)]+)/gi;

const COOKIE_HEADER_RE = /(["'])(Cookie|Set-Cookie)\s*:\s*([^"'\r\n]+)\1|(?<![A-Za-z0-9_-])(Cookie|Set-Cookie)\s*:\s*(?!\[REDACTED(?:_PRIVATE_KEY)?\])([^\r\n"']+?)(?=\r|\n|["'](?:\s*[,}\]])|["']|$)/gi;

const SENSITIVE_HEADER_RE = /(["'])(X-API-Key|Api-Key|X-Auth-Token|X-Access-Token|X-Session-Token|X-Webhook-Secret|X-Hub-Signature(?:-256)?|X-Signature)\s*:\s*([^"'\r\n]+)\1|(?<![A-Za-z0-9_-])(X-API-Key|Api-Key|X-Auth-Token|X-Access-Token|X-Session-Token|X-Webhook-Secret|X-Hub-Signature(?:-256)?|X-Signature)\s*:\s*(?!\[REDACTED(?:_PRIVATE_KEY)?\])([^\r\n"'`\s,}\]]+)/gi;

// curl -b / --cookie and -u / --user flags
const CURL_SENSITIVE_FLAG_RE = /(\s(?:--cookie|-b|--user|-u)(?:\s+|=))(["'])([^"'\r\n]+)\2|(\s(?:--cookie|-b|--user|-u)(?:\s+|=))(?!\[REDACTED(?:_PRIVATE_KEY)?\])([^\s"'`\r\n]+)/g;

// Standalone Bearer / Basic auth tokens (negative lookahead prevents re-redacting `[REDACTED]`)
const BEARER_TOKEN_RE = /\b(Bearer)\s+(?!\[REDACTED(?:_PRIVATE_KEY)?\])([^\s"'`,;}\]<>)]{4,})/gi;
const BASIC_TOKEN_RE = /\b(Basic)\s+(?!\[REDACTED(?:_PRIVATE_KEY)?\])([A-Za-z0-9+/=]{12,}|[^\s"'`,;}\]<>)]+:[^\s"'`,;}\]<>)]+)/g;

// Standalone cookie assignments for AgentDock web auth cookies (including per-instance hashed names)
const AGENTDOCK_COOKIE_ASSIGN_RE = /\b(agentdock_web(?:_session)?(?:_[0-9a-f]{6,16})?)=((?!\[REDACTED(?:_PRIVATE_KEY)?\])[^;\s"'`,}\])<>]+)/gi;

// Standalone token prefixes (AgentDock v1., OpenAI/Anthropic sk-, GitHub ghp_/..., Feishu t-/u-, cli_secret, JWTs, etc.)
const STANDALONE_TOKEN_PATTERNS: readonly RegExp[] = [
  // AgentDock v1.* tokens (including multi-segment signed tokens)
  /(?<![A-Za-z0-9_.-])v1\.[A-Za-z0-9_-]{12,}(?:\.[A-Za-z0-9_-]{6,})*/g,
  // OpenAI / Anthropic / Stripe / xAI keys
  /(?<![A-Za-z0-9_-])(?:sk-(?:proj-|ant-|live-|test-)?|rk_(?:live|test)_|xai-)[A-Za-z0-9_-]{16,}/g,
  // GitHub tokens
  /(?<![A-Za-z0-9_-])(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})/g,
  // GitLab / Slack / npm / PyPI / Google / AWS access keys
  /(?<![A-Za-z0-9_-])(?:glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{16,}|pypi-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{30,}|(?:AKIA|ASIA)[0-9A-Z]{16})(?![A-Za-z0-9_-])/g,
  // Feishu / Lark tenant_access_token (t-...), user_access_token (u-...), cli_secret...
  /(?<![A-Za-z0-9_/-])(?:t|u)-[A-Za-z0-9_-]{16,}/g,
  /(?<![A-Za-z0-9_-])cli_secret[A-Za-z0-9_-]{4,}/gi,
  // Standard 3-part JWTs and 2-part AgentDock HMAC tokens (eyJ...payload.signature)
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{24,}/g
];

// JSON-style stringified fields: "appSecret": "value"
const INLINE_JSON_KV_RE = /("([A-Za-z0-9_.-]{2,64})"\s*:\s*")([^"\\\r\n]*(?:\\.[^"\\\r\n]*)*)(")/g;

// Shell / env / log key=value (handled separately from key: value so labels like `Env: LARK_APP_SECRET=foo` never swallow `=`)
const INLINE_EQ_QUOTED_RE = /(?<![A-Za-z0-9_.-])([A-Za-z_][A-Za-z0-9_.-]{1,63})(\s*=\s*)(["'])([^"'\r\n]+)\3/g;
const INLINE_EQ_BARE_RE = /(?<![A-Za-z0-9_.-])([A-Za-z_][A-Za-z0-9_.-]{1,63})(\s*=\s*)(?!\[REDACTED(?:_PRIVATE_KEY)?\])([^\s"'`,;}\]<>]+)/g;
const INLINE_COLON_QUOTED_RE = /(?<![A-Za-z0-9_.-])([A-Za-z_][A-Za-z0-9_.-]{1,63})(\s*:\s*)(["'])([^"'\r\n]+)\3/g;
const INLINE_COLON_BARE_RE = /(?<![A-Za-z0-9_.-])([A-Za-z_][A-Za-z0-9_.-]{1,63})(\s*:\s*)(?!\[REDACTED(?:_PRIVATE_KEY)?\])([^\s"'`,;}\]<>=]+)/g;

function isAlreadyRedacted(value: string): boolean {
  const trimmed = value.trim();
  return !trimmed || trimmed === REDACTED_VALUE || trimmed === REDACTED_PRIVATE_KEY || trimmed === '***';
}

export interface TraceRedactorOptions {
  /** When false, returns a no-op pass-through redactor (raw export). Defaults to true. */
  enabled?: boolean;
  /** Rule categories to enforce when enabled. Defaults to all 4 categories. */
  rules?: readonly TraceRedactionRuleId[];
}

export interface TraceRedactor {
  redactString(input: string): string;
  redactValue<T>(value: T, keyHint?: string): T;
  readonly enabled: boolean;
  readonly activeRules: readonly TraceRedactionRuleId[];
  readonly count: number;
  readonly countsByRule: Readonly<Partial<Record<TraceRedactionRuleId, number>>>;
}

export function createTraceRedactor(
  extraSecrets: readonly (string | undefined | null)[] = [],
  options: TraceRedactorOptions = {}
): TraceRedactor {
  const activeRules: TraceRedactionRuleId[] = options.enabled === false
    ? []
    : options.rules === undefined
      ? [...TRACE_REDACTION_RULE_IDS]
      : TRACE_REDACTION_RULE_IDS.filter(rule => options.rules!.includes(rule));

  if (!activeRules.length) {
    return {
      redactString: input => input,
      redactValue: value => value,
      enabled: false,
      activeRules: [],
      count: 0,
      countsByRule: {}
    };
  }

  const ruleSet = new Set<TraceRedactionRuleId>(activeRules);
  const hasTokens = ruleSet.has('tokens');
  const hasHeaders = ruleSet.has('headers');
  const hasUrls = ruleSet.has('urls');
  const hasFields = ruleSet.has('fields');

  let count = 0;
  const countsByRule: Partial<Record<TraceRedactionRuleId, number>> = {};
  const bump = (rule: TraceRedactionRuleId, delta = 1) => {
    if (delta <= 0) return;
    count += delta;
    countsByRule[rule] = (countsByRule[rule] ?? 0) + delta;
  };

  // Deduplicate and sort longest-first so shorter substrings don't partially redact longer secrets.
  const secretLiterals: string[] = [];
  if (hasFields) {
    const seen = new Set<string>();
    for (const raw of extraSecrets) {
      const trimmed = raw?.trim();
      if (!trimmed || trimmed.length < 6 || isAlreadyRedacted(trimmed)) continue;
      for (const candidate of [trimmed, encodeURIComponent(trimmed)]) {
        if (candidate.length >= 6 && !seen.has(candidate)) {
          seen.add(candidate);
          secretLiterals.push(candidate);
        }
      }
    }
    secretLiterals.sort((a, b) => b.length - a.length);
  }

  const matchKeyRule = (key: string | undefined): TraceRedactionRuleId | undefined => {
    if (!key) return undefined;
    if (hasHeaders && isSensitiveHeaderKeyName(key)) return 'headers';
    if (hasFields && isSensitiveFieldKeyName(key)) return 'fields';
    return undefined;
  };

  const redactString = (input: string): string => {
    if (!input) return input;
    let text = input;

    if (hasUrls) {
      // 1. Private key blocks
      text = text.replace(PRIVATE_KEY_BLOCK_RE, () => {
        bump('urls');
        return REDACTED_PRIVATE_KEY;
      });
    }

    if (hasFields) {
      // 2. Known literal secrets from config / runtime
      for (const literal of secretLiterals) {
        if (text.includes(literal)) {
          const parts = text.split(literal);
          bump('fields', parts.length - 1);
          text = parts.join(REDACTED_VALUE);
        }
      }
    }

    if (hasUrls) {
      // 3. URLs with userinfo credentials (user:pass@host or token@host)
      text = text.replace(URL_USERINFO_RE, (full, scheme: string, userinfo: string) => {
        if (isAlreadyRedacted(userinfo)) return full;
        bump('urls');
        return `${scheme}${REDACTED_VALUE}@`;
      });

      // 4. URLs with sensitive query / fragment parameters (?t=, ?token=, ?access_token=, etc.)
      text = text.replace(URL_SENSITIVE_PARAM_RE, (full, sep: string, name: string, val: string) => {
        if (isAlreadyRedacted(val)) return full;
        bump('urls');
        return `${sep}${name}=${REDACTED_VALUE}`;
      });
    }

    if (hasHeaders) {
      // 5. HTTP Authorization / Cookie / Set-Cookie / API-key headers (quoted or unquoted in a single pass)
      text = text.replace(
        AUTH_HEADER_RE,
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
            if (isAlreadyRedacted(qValue)) return full;
            bump('headers');
            return `${quote}${qHeader}: ${qScheme ? `${qScheme} ` : ''}${REDACTED_VALUE}${quote}`;
          }
          if (uHeader && uValue !== undefined) {
            if (isAlreadyRedacted(uValue)) return full;
            bump('headers');
            return `${uHeader}: ${uScheme ? `${uScheme} ` : ''}${REDACTED_VALUE}`;
          }
          return full;
        }
      );

      text = text.replace(
        COOKIE_HEADER_RE,
        (
          full,
          quote: string | undefined,
          qHeader: string | undefined,
          qValue: string | undefined,
          uHeader: string | undefined,
          uValue: string | undefined
        ) => {
          if (quote && qHeader && qValue !== undefined) {
            if (isAlreadyRedacted(qValue)) return full;
            bump('headers');
            return `${quote}${qHeader}: ${REDACTED_VALUE}${quote}`;
          }
          if (uHeader && uValue !== undefined) {
            if (isAlreadyRedacted(uValue)) return full;
            bump('headers');
            return `${uHeader}: ${REDACTED_VALUE}`;
          }
          return full;
        }
      );

      text = text.replace(
        SENSITIVE_HEADER_RE,
        (
          full,
          quote: string | undefined,
          qHeader: string | undefined,
          qValue: string | undefined,
          uHeader: string | undefined,
          uValue: string | undefined
        ) => {
          if (quote && qHeader && qValue !== undefined) {
            if (isAlreadyRedacted(qValue)) return full;
            bump('headers');
            return `${quote}${qHeader}: ${REDACTED_VALUE}${quote}`;
          }
          if (uHeader && uValue !== undefined) {
            if (isAlreadyRedacted(uValue)) return full;
            bump('headers');
            return `${uHeader}: ${REDACTED_VALUE}`;
          }
          return full;
        }
      );

      // 6. curl -b / --cookie / -u / --user & standalone AgentDock cookies
      text = text.replace(
        CURL_SENSITIVE_FLAG_RE,
        (
          full,
          qPrefix: string | undefined,
          quote: string | undefined,
          qValue: string | undefined,
          uPrefix: string | undefined,
          uValue: string | undefined
        ) => {
          if (qPrefix && quote && qValue !== undefined) {
            if (isAlreadyRedacted(qValue)) return full;
            bump('headers');
            return `${qPrefix}${quote}${REDACTED_VALUE}${quote}`;
          }
          if (uPrefix && uValue !== undefined) {
            if (isAlreadyRedacted(uValue)) return full;
            bump('headers');
            return `${uPrefix}${REDACTED_VALUE}`;
          }
          return full;
        }
      );

      text = text.replace(AGENTDOCK_COOKIE_ASSIGN_RE, (full, name: string, value: string) => {
        if (isAlreadyRedacted(value)) return full;
        bump('headers');
        return `${name}=${REDACTED_VALUE}`;
      });
    }

    if (hasTokens) {
      // 7. Standalone Bearer / Basic schemes
      text = text.replace(BEARER_TOKEN_RE, (full, scheme: string, token: string) => {
        if (isAlreadyRedacted(token)) return full;
        bump('tokens');
        return `${scheme} ${REDACTED_VALUE}`;
      });
      text = text.replace(BASIC_TOKEN_RE, (full, scheme: string, token: string) => {
        if (isAlreadyRedacted(token)) return full;
        bump('tokens');
        return `${scheme} ${REDACTED_VALUE}`;
      });

      // 8. Standalone known secret token formats
      for (const pattern of STANDALONE_TOKEN_PATTERNS) {
        text = text.replace(pattern, match => {
          if (isAlreadyRedacted(match)) return match;
          bump('tokens');
          return REDACTED_VALUE;
        });
      }
    }

    if (hasFields || hasHeaders) {
      // 9. Inline JSON sensitive fields ("appSecret": "...")
      text = text.replace(INLINE_JSON_KV_RE, (full, prefix: string, key: string, value: string, suffix: string) => {
        const rule = matchKeyRule(key);
        if (!rule || isAlreadyRedacted(value)) return full;
        bump(rule);
        return `${prefix}${REDACTED_VALUE}${suffix}`;
      });

      // 10. Inline env / key=value / key: value sensitive assignments
      const redactBareAssign = (full: string, key: string, sep: string, value: string) => {
        const rule = matchKeyRule(key);
        if (!rule || isAlreadyRedacted(value)) return full;
        if (
          value === '{' || value === '[' || value === 'null' || value === 'undefined' || value === 'true' || value === 'false'
          || /^(?:Bearer|Basic|Token|Digest|ApiKey|Bot)$/i.test(value)
        ) {
          return full;
        }
        bump(rule);
        return `${key}${sep}${REDACTED_VALUE}`;
      };
      const redactQuotedAssign = (full: string, key: string, sep: string, quote: string, value: string) => {
        const rule = matchKeyRule(key);
        if (!rule || isAlreadyRedacted(value)) return full;
        bump(rule);
        return `${key}${sep}${quote}${REDACTED_VALUE}${quote}`;
      };
      text = text.replace(INLINE_EQ_QUOTED_RE, redactQuotedAssign);
      text = text.replace(INLINE_EQ_BARE_RE, redactBareAssign);
      text = text.replace(INLINE_COLON_QUOTED_RE, redactQuotedAssign);
      text = text.replace(INLINE_COLON_BARE_RE, redactBareAssign);
    }

    return text;
  };

  const MAX_DEPTH = 32;

  const visit = (
    value: unknown,
    keyHint: string | undefined,
    forcedRule: TraceRedactionRuleId | undefined,
    depth: number,
    seenObjects: WeakSet<object>
  ): unknown => {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') {
      if (forcedRule) {
        if (isAlreadyRedacted(value)) return value;
        bump(forcedRule);
        return REDACTED_VALUE;
      }
      return redactString(value);
    }
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value !== 'object') return value;

    if (depth >= MAX_DEPTH) return '[MAX_DEPTH_TRUNCATED]';
    if (seenObjects.has(value)) return '[CIRCULAR]';
    seenObjects.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map(item => visit(item, keyHint, forcedRule, depth + 1, seenObjects));
      }
      const record = value as Record<string, unknown>;
      const pairKeyName = typeof record.key === 'string'
        ? record.key
        : typeof record.name === 'string'
          ? record.name
          : undefined;
      const pairRule = matchKeyRule(pairKeyName);
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(record)) {
        const nextRule = forcedRule ?? matchKeyRule(k) ?? (k === 'value' ? pairRule : undefined);
        out[k] = visit(v, k, nextRule, depth + 1, seenObjects);
      }
      return out;
    } finally {
      seenObjects.delete(value);
    }
  };

  return {
    redactString,
    redactValue<T>(value: T, keyHint?: string): T {
      const forcedRule = matchKeyRule(keyHint);
      return visit(value, keyHint, forcedRule, 0, new WeakSet<object>()) as T;
    },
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

function collectSecretLeavesFromJson(value: unknown, out: Set<string>, depth = 0): void {
  if (!value || typeof value !== 'object' || depth > 12) return;
  if (Array.isArray(value)) {
    for (const item of value) collectSecretLeavesFromJson(item, out, depth + 1);
    return;
  }
  const record = value as Record<string, unknown>;
  // Handle webhook header objects shaped like { key: 'Authorization', value: 'Bearer ...' }
  if (typeof record.key === 'string' && typeof record.value === 'string' && isSensitiveKeyName(record.key)) {
    const val = record.value.trim();
    if (val.length >= 6 && !isAlreadyRedacted(val)) out.add(val);
  }
  for (const [k, v] of Object.entries(record)) {
    if (typeof v === 'string' && isSensitiveKeyName(k)) {
      const val = v.trim();
      if (val.length >= 6 && !isAlreadyRedacted(val)) out.add(val);
    } else if (v && typeof v === 'object') {
      collectSecretLeavesFromJson(v, out, depth + 1);
    }
  }
}

/**
 * Collect configured secret literals (web access secret, Lark bot App Secrets, LLM API keys,
 * webhook secrets) from the shared configs repository as defense-in-depth for bare secret values.
 */
export async function collectKnownConfigSecrets(config?: ConfigRepository): Promise<string[]> {
  if (!config) return [];
  const secrets = new Set<string>();
  const rawKeys = ['web.access_secret'];
  const jsonKeys = ['lark.bots', 'lark.config', 'llm.endpoint', 'notifications.config'];
  await Promise.all([
    ...rawKeys.map(async key => {
      try {
        const value = (await config.get(key))?.trim();
        if (value && value.length >= 6) secrets.add(value);
      } catch { /* ignore */ }
    }),
    ...jsonKeys.map(async key => {
      try {
        const raw = await config.get(key);
        if (!raw?.trim()) return;
        collectSecretLeavesFromJson(JSON.parse(raw), secrets);
      } catch { /* ignore */ }
    })
  ]);
  return [...secrets];
}
