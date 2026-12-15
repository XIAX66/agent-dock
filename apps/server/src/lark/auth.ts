import { execFile } from 'node:child_process';
import { createHash, createPrivateKey, randomUUID, sign, type KeyObject } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { abortable } from '../abortable.js';

export class LarkServiceError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode = 400,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'LarkServiceError';
  }
}

export const larkAuthModes = ['app_secret', 'client_assertion'] as const;
export type LarkAuthMode = (typeof larkAuthModes)[number];

export const larkAssertionProviderTypes = ['private_key', 'exec'] as const;
export type LarkAssertionProviderType = (typeof larkAssertionProviderTypes)[number];

export const larkJwtAlgorithms = ['RS256', 'ES256'] as const;
export type LarkJwtAlgorithm = (typeof larkJwtAlgorithms)[number];

export const defaultLarkAssertionTtlSeconds = 120;
export const minLarkAssertionTtlSeconds = 30;
export const maxLarkAssertionTtlSeconds = 300;
export const defaultLarkExecTimeoutMs = 10_000;
export const minLarkExecTimeoutMs = 500;
export const maxLarkExecTimeoutMs = 60_000;
export const defaultLarkOpenApiDomain = 'https://open.feishu.cn';

export const OAUTH_TOKEN_URI = '/oauth/v3/token';
export const GRANT_TYPE_JWT_BEARER = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
export const CLIENT_ASSERTION_TYPE_JWT_BEARER = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
export const X_TARGET_SERVICE = 'X-Target-Service';

/**
 * Official OpenAPI host -> OAuth base URL mapping (frozen, exact host lookup,
 * matching @larksuiteoapi/node-sdk OAUTH_DOMAIN_MAP).
 */
export const OAUTH_DOMAIN_MAP: Readonly<Record<string, string>> = Object.freeze({
  'open.feishu.cn': 'https://accounts.feishu.cn',
  'open.larksuite.com': 'https://accounts.larksuite.com'
});

export interface LarkTargetInfo {
  targetService: string;
  targetPrefix?: string;
}

export interface LarkClientAssertionToken {
  value: string;
  targetInfo?: LarkTargetInfo;
}

/** Matches @larksuiteoapi/node-sdk ClientAssertionProvider contract (with optional AbortSignal extension). */
export interface LarkClientAssertionProvider {
  retrieveToken(aud: string, options?: { signal?: AbortSignal }): LarkClientAssertionToken | Promise<LarkClientAssertionToken>;
}

export interface LarkPrivateKeyAssertionConfig {
  type: 'private_key';
  /** Absolute path to a PEM-encoded RSA or EC (P-256) private key file. */
  privateKeyPath?: string;
  /** Inline PEM-encoded RSA or EC (P-256) private key (stored in DB like appSecret; never returned to clients). */
  privateKeyPem?: string;
  /** Optional JWT header `kid` (Key ID). */
  keyId?: string;
  /** Optional signing algorithm; inferred from private key type when omitted (RSA -> RS256, EC P-256 -> ES256). */
  algorithm?: LarkJwtAlgorithm;
  /** Short-lived assertion TTL in seconds (30..300, default 120). */
  ttlSeconds?: number;
}

export interface LarkExecAssertionConfig {
  type: 'exec';
  /** Executable path or command name; executed directly via execFile with shell: false. */
  command: string;
  /** Fixed argument array passed to execFile without shell expansion. */
  args?: string[];
  /** Timeout in milliseconds (500..60000, default 10000). */
  timeoutMs?: number;
}

export type LarkClientAssertionConfig = LarkPrivateKeyAssertionConfig | LarkExecAssertionConfig;

export type LarkClientAssertionConfigInput =
  | {
      type: 'private_key';
      privateKeyPath?: string | null;
      privateKeyPem?: string | null;
      keyId?: string | null;
      algorithm?: LarkJwtAlgorithm | '' | null;
      ttlSeconds?: number | null;
    }
  | {
      type: 'exec';
      command?: string;
      args?: string[];
      timeoutMs?: number | null;
    };

export type PublicLarkClientAssertionConfig =
  | {
      type: 'private_key';
      privateKeyPath?: string;
      hasPrivateKeyPem: boolean;
      keyId?: string;
      algorithm?: LarkJwtAlgorithm;
      ttlSeconds?: number;
    }
  | {
      type: 'exec';
      command: string;
      args?: string[];
      timeoutMs?: number;
    };

export interface LarkBotAuthFields {
  appId: string;
  authMode?: LarkAuthMode;
  appSecret?: string;
  clientAssertion?: LarkClientAssertionConfig;
  domain?: string;
  oauthBaseUrl?: string;
}

const JWT_THREE_PART_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const PRIVATE_KEY_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const INLINE_JWT_RE = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const MAX_EXEC_STDOUT_BYTES = 64 * 1024;

const ensureScheme = (raw: string): string => (raw.includes('://') ? raw : `https://${raw}`);

/**
 * Normalize an endpoint base URL (`domain` or `oauthBaseUrl`).
 * Requires https:// (allowing http:// only on loopback for local mock/dev),
 * forbids URL userinfo, and strips trailing slashes.
 */
export function normalizeLarkEndpointUrl(raw: string | undefined | null, fieldName: string): string | undefined {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(ensureScheme(trimmed));
  } catch {
    throw new LarkServiceError('INVALID_LARK_CONFIG', `${fieldName} must be a valid URL`, 400);
  }
  const isLoopback = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new LarkServiceError('INVALID_LARK_CONFIG', `${fieldName} must use https://`, 400);
  }
  if (parsed.username || parsed.password) {
    throw new LarkServiceError('INVALID_LARK_CONFIG', `${fieldName} must not contain userinfo`, 400);
  }
  if (!parsed.host) {
    throw new LarkServiceError('INVALID_LARK_CONFIG', `${fieldName} must include a valid host`, 400);
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.protocol}//${parsed.host}${normalizedPath === '/' ? '' : normalizedPath}`;
}

/** Extract the audience host (incl. port) from a URL. Throws if unparseable. */
export function extractAudFromUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(ensureScheme(rawUrl));
  } catch {
    throw new LarkServiceError('INVALID_LARK_CONFIG', `Invalid Lark endpoint URL: ${rawUrl}`, 400);
  }
  if (!parsed.host) {
    throw new LarkServiceError('INVALID_LARK_CONFIG', `Invalid Lark endpoint URL: ${rawUrl}`, 400);
  }
  return parsed.host;
}

/**
 * Resolve OAuth base URL:
 * 1) explicit `oauthBaseUrl` (normalized),
 * 2) official domain mapping (`open.feishu.cn` / `open.larksuite.com`),
 * 3) throw if custom domain does not specify `oauthBaseUrl`.
 */
export function resolveOauthBaseUrl(config: { domain?: string; oauthBaseUrl?: string }): string {
  const explicit = normalizeLarkEndpointUrl(config.oauthBaseUrl, 'oauthBaseUrl');
  if (explicit) return explicit;
  const aud = extractAudFromUrl(config.domain?.trim() || defaultLarkOpenApiDomain);
  const mapped = OAUTH_DOMAIN_MAP[aud];
  if (mapped) return mapped;
  throw new LarkServiceError(
    'INVALID_LARK_CONFIG',
    'oauthBaseUrl is required when domain is not open.feishu.cn or open.larksuite.com',
    400
  );
}

export function resolveOauthAud(config: { domain?: string; oauthBaseUrl?: string }): string {
  return extractAudFromUrl(resolveOauthBaseUrl(config));
}

/**
 * Build GDPR proxy URL matching @larksuiteoapi/node-sdk `buildProxyUrl`:
 * enforces https://, rejects userinfo and `..` path traversal.
 */
export function buildProxyUrl(targetInfo: LarkTargetInfo, apiPath: string): string {
  const targetService = String(targetInfo?.targetService ?? '').trim();
  if (!targetService) {
    throw new LarkServiceError('LARK_ASSERTION_INVALID', 'targetInfo.targetService is required', 502);
  }
  let parsed: URL;
  try {
    parsed = new URL(ensureScheme(targetService));
  } catch {
    throw new LarkServiceError('LARK_ASSERTION_INVALID', 'targetInfo.targetService must be a valid URL', 502);
  }
  if (parsed.protocol !== 'https:') {
    throw new LarkServiceError('LARK_ASSERTION_INVALID', 'targetInfo.targetService must use https', 502);
  }
  if (parsed.username || parsed.password) {
    throw new LarkServiceError('LARK_ASSERTION_INVALID', 'targetInfo.targetService must not contain userinfo', 502);
  }
  const prefix = targetInfo.targetPrefix ? String(targetInfo.targetPrefix) : '';
  const path = `${prefix}${apiPath}`.replace(/\/{2,}/g, '/');
  if (/(^|\/)\.\.(\/|$)/.test(path)) {
    throw new LarkServiceError('LARK_ASSERTION_INVALID', 'targetInfo.targetPrefix must not contain path traversal', 502);
  }
  return `${parsed.protocol}//${parsed.host}${path}`;
}

export function resolveLarkAuthMode(value?: string | null): LarkAuthMode {
  return value === 'client_assertion' ? 'client_assertion' : 'app_secret';
}

export function validatePrivateKeyPem(pem: string, requestedAlgorithm?: LarkJwtAlgorithm): { key: KeyObject; algorithm: LarkJwtAlgorithm } {
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch (error) {
    throw new LarkServiceError(
      'INVALID_LARK_CONFIG',
      `Invalid PEM private key: ${error instanceof Error ? error.message : String(error)}`,
      400
    );
  }
  const keyType = key.asymmetricKeyType;
  if (keyType === 'rsa' || keyType === 'rsa-pss') {
    if (requestedAlgorithm && requestedAlgorithm !== 'RS256') {
      throw new LarkServiceError('INVALID_LARK_CONFIG', `RSA private key is incompatible with algorithm ${requestedAlgorithm}`, 400);
    }
    return { key, algorithm: 'RS256' };
  }
  if (keyType === 'ec') {
    const curve = key.asymmetricKeyDetails?.namedCurve;
    if (curve && curve !== 'prime256v1') {
      throw new LarkServiceError('INVALID_LARK_CONFIG', `Unsupported EC curve ${curve}; ES256 requires P-256 (prime256v1)`, 400);
    }
    if (requestedAlgorithm && requestedAlgorithm !== 'ES256') {
      throw new LarkServiceError('INVALID_LARK_CONFIG', `EC private key is incompatible with algorithm ${requestedAlgorithm}`, 400);
    }
    return { key, algorithm: 'ES256' };
  }
  throw new LarkServiceError('INVALID_LARK_CONFIG', `Unsupported private key type: ${String(keyType ?? 'unknown')} (expected RSA or EC P-256)`, 400);
}

/**
 * Normalize & validate stored or incoming `clientAssertion` configuration.
 * When `previous` is provided (update flow), an omitted/blank inline PEM preserves
 * `previous.privateKeyPem` unless `privateKeyPath` is supplied.
 */
export function normalizeLarkClientAssertionConfig(
  input: LarkClientAssertionConfigInput | LarkClientAssertionConfig | undefined | null,
  previous?: LarkClientAssertionConfig
): LarkClientAssertionConfig | undefined {
  if (input === null) return undefined;
  if (input === undefined) return previous;
  if (typeof input !== 'object') {
    throw new LarkServiceError('INVALID_LARK_CONFIG', 'clientAssertion must be an object', 400);
  }

  if (input.type === 'private_key') {
    const prevPk = previous?.type === 'private_key' ? previous : undefined;
    const rawPath = input.privateKeyPath === undefined
      ? undefined
      : String(input.privateKeyPath ?? '').trim();
    const rawPem = input.privateKeyPem === undefined
      ? undefined
      : String(input.privateKeyPem ?? '').trim();

    let privateKeyPath: string | undefined;
    let privateKeyPem: string | undefined;

    if (rawPem) {
      privateKeyPem = rawPem;
      privateKeyPath = undefined;
    } else if (rawPath) {
      privateKeyPath = rawPath;
      privateKeyPem = undefined;
    } else if (input.privateKeyPath === undefined && input.privateKeyPem === undefined && prevPk) {
      privateKeyPath = prevPk.privateKeyPath;
      privateKeyPem = prevPk.privateKeyPem;
    } else if (rawPath === '' && !rawPem && prevPk?.privateKeyPem) {
      // Inline PEM mode with empty input: keep existing inline PEM unchanged.
      privateKeyPem = prevPk.privateKeyPem;
    } else if (!rawPath && rawPem === '' && prevPk?.privateKeyPem) {
      privateKeyPem = prevPk.privateKeyPem;
    } else if (!rawPath && rawPem === '' && prevPk?.privateKeyPath && input.privateKeyPath === undefined) {
      privateKeyPath = prevPk.privateKeyPath;
    }

    if (!privateKeyPath && !privateKeyPem) {
      throw new LarkServiceError('INVALID_LARK_CONFIG', 'Private key path or inline PEM is required for private_key client assertion', 400);
    }
    if (privateKeyPath && !isAbsolute(privateKeyPath)) {
      throw new LarkServiceError('INVALID_LARK_CONFIG', 'Private key path must be an absolute path', 400);
    }

    const rawAlg = input.algorithm === undefined ? prevPk?.algorithm : (input.algorithm || undefined);
    if (rawAlg !== undefined && !(larkJwtAlgorithms as readonly string[]).includes(rawAlg)) {
      throw new LarkServiceError('INVALID_LARK_CONFIG', `Unsupported JWT algorithm: ${String(rawAlg)}`, 400);
    }
    const algorithm = rawAlg as LarkJwtAlgorithm | undefined;

    if (privateKeyPem) {
      validatePrivateKeyPem(privateKeyPem, algorithm);
    }

    const rawKeyId = input.keyId === undefined ? prevPk?.keyId : String(input.keyId ?? '').trim() || undefined;
    const rawTtl = input.ttlSeconds === undefined || input.ttlSeconds === null
      ? (prevPk?.ttlSeconds ?? defaultLarkAssertionTtlSeconds)
      : Number(input.ttlSeconds);
    if (!Number.isInteger(rawTtl) || rawTtl < minLarkAssertionTtlSeconds || rawTtl > maxLarkAssertionTtlSeconds) {
      throw new LarkServiceError(
        'INVALID_LARK_CONFIG',
        `Assertion TTL must be an integer between ${minLarkAssertionTtlSeconds} and ${maxLarkAssertionTtlSeconds} seconds`,
        400
      );
    }

    return {
      type: 'private_key',
      ...(privateKeyPath ? { privateKeyPath } : {}),
      ...(privateKeyPem ? { privateKeyPem } : {}),
      ...(rawKeyId ? { keyId: rawKeyId } : {}),
      ...(algorithm ? { algorithm } : {}),
      ttlSeconds: rawTtl
    };
  }

  if (input.type === 'exec') {
    const prevExec = previous?.type === 'exec' ? previous : undefined;
    const command = (input.command === undefined ? (prevExec?.command ?? '') : String(input.command)).trim();
    if (!command) {
      throw new LarkServiceError('INVALID_LARK_CONFIG', 'Command is required for exec client assertion provider', 400);
    }
    if (/[\r\n\0]/.test(command)) {
      throw new LarkServiceError('INVALID_LARK_CONFIG', 'Exec provider command contains invalid control characters', 400);
    }
    const rawArgs = input.args === undefined ? prevExec?.args : input.args;
    if (rawArgs !== undefined && (!Array.isArray(rawArgs) || rawArgs.some(arg => typeof arg !== 'string' || arg.includes('\0')))) {
      throw new LarkServiceError('INVALID_LARK_CONFIG', 'Exec provider args must be an array of strings', 400);
    }
    const args = rawArgs?.length ? [...rawArgs] : undefined;
    const rawTimeout = input.timeoutMs === undefined || input.timeoutMs === null
      ? (prevExec?.timeoutMs ?? defaultLarkExecTimeoutMs)
      : Number(input.timeoutMs);
    if (!Number.isInteger(rawTimeout) || rawTimeout < minLarkExecTimeoutMs || rawTimeout > maxLarkExecTimeoutMs) {
      throw new LarkServiceError(
        'INVALID_LARK_CONFIG',
        `Exec provider timeout must be an integer between ${minLarkExecTimeoutMs} and ${maxLarkExecTimeoutMs} ms`,
        400
      );
    }
    return {
      type: 'exec',
      command,
      ...(args ? { args } : {}),
      timeoutMs: rawTimeout
    };
  }

  throw new LarkServiceError('INVALID_LARK_CONFIG', `Unsupported clientAssertion provider type: ${String((input as { type?: unknown }).type ?? '')}`, 400);
}

/** Lenient reader used when loading persisted JSON from SQLite (returns undefined instead of throwing). */
export function normalizeStoredClientAssertionConfig(raw: unknown): LarkClientAssertionConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  try {
    return normalizeLarkClientAssertionConfig(raw as LarkClientAssertionConfigInput);
  } catch {
    return undefined;
  }
}

/** Safe public projection: NEVER exposes `privateKeyPem`. */
export function publicLarkClientAssertion(config?: LarkClientAssertionConfig): PublicLarkClientAssertionConfig | undefined {
  if (!config) return undefined;
  if (config.type === 'private_key') {
    return {
      type: 'private_key',
      ...(config.privateKeyPath ? { privateKeyPath: config.privateKeyPath } : {}),
      hasPrivateKeyPem: Boolean(config.privateKeyPem),
      ...(config.keyId ? { keyId: config.keyId } : {}),
      ...(config.algorithm ? { algorithm: config.algorithm } : {}),
      ...(config.ttlSeconds ? { ttlSeconds: config.ttlSeconds } : {})
    };
  }
  return {
    type: 'exec',
    command: config.command,
    ...(config.args?.length ? { args: [...config.args] } : {}),
    ...(config.timeoutMs ? { timeoutMs: config.timeoutMs } : {})
  };
}

/**
 * Sign a short-lived RFC 7523 `private_key_jwt` assertion using Node.js native `node:crypto`.
 * Supports RS256 and ES256 (with `dsaEncoding: 'ieee-p1363'` for JWS compatibility).
 */
export function signClientAssertionJwt(input: {
  appId: string;
  aud: string;
  privateKeyPem: string;
  keyId?: string;
  algorithm?: LarkJwtAlgorithm;
  ttlSeconds?: number;
  nowMs?: number;
  jti?: string;
}): string {
  const appId = input.appId.trim();
  const aud = input.aud.trim();
  if (!appId) throw new LarkServiceError('LARK_ASSERTION_INVALID', 'appId is required to sign client assertion', 400);
  if (!aud) throw new LarkServiceError('LARK_ASSERTION_INVALID', 'aud is required to sign client assertion', 400);
  const { key, algorithm } = validatePrivateKeyPem(input.privateKeyPem, input.algorithm);
  const ttlSeconds = input.ttlSeconds ?? defaultLarkAssertionTtlSeconds;
  const iat = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const exp = iat + ttlSeconds;
  const header: Record<string, string> = {
    alg: algorithm,
    typ: 'JWT',
    ...(input.keyId?.trim() ? { kid: input.keyId.trim() } : {})
  };
  const payload = {
    iss: appId,
    sub: appId,
    aud,
    iat,
    exp,
    jti: input.jti ?? randomUUID()
  };
  const encodedHeader = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url');
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = algorithm === 'ES256'
    ? sign('sha256', Buffer.from(signingInput, 'utf8'), { key, dsaEncoding: 'ieee-p1363' })
    : sign('sha256', Buffer.from(signingInput, 'utf8'), key);
  return `${signingInput}.${signature.toString('base64url')}`;
}

function parseExecAssertionOutput(stdout: string): LarkClientAssertionToken {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new LarkServiceError('LARK_ASSERTION_FAILED', 'Exec credential provider returned empty output', 502);
  }
  if (trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new LarkServiceError('LARK_ASSERTION_FAILED', 'Exec credential provider returned invalid JSON', 502);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new LarkServiceError('LARK_ASSERTION_FAILED', 'Exec credential provider JSON must be an object', 502);
    }
    const record = parsed as Record<string, unknown>;
    const value = typeof record.value === 'string' ? record.value.trim() : '';
    if (!value) {
      throw new LarkServiceError('LARK_ASSERTION_FAILED', 'Exec credential provider JSON did not include a non-empty "value" field', 502);
    }
    let targetInfo: LarkTargetInfo | undefined;
    if (record.targetInfo !== undefined && record.targetInfo !== null) {
      if (typeof record.targetInfo !== 'object' || Array.isArray(record.targetInfo)) {
        throw new LarkServiceError('LARK_ASSERTION_FAILED', 'Exec credential provider targetInfo must be an object', 502);
      }
      const rawTarget = record.targetInfo as Record<string, unknown>;
      const targetService = typeof rawTarget.targetService === 'string' ? rawTarget.targetService.trim() : '';
      const targetPrefix = typeof rawTarget.targetPrefix === 'string' ? rawTarget.targetPrefix : undefined;
      targetInfo = { targetService, ...(targetPrefix !== undefined ? { targetPrefix } : {}) };
      // Validate early so invalid/non-https proxy targets fail fast.
      buildProxyUrl(targetInfo, OAUTH_TOKEN_URI);
    }
    return { value, ...(targetInfo ? { targetInfo } : {}) };
  }
  if (JWT_THREE_PART_RE.test(trimmed)) {
    return { value: trimmed };
  }
  throw new LarkServiceError(
    'LARK_ASSERTION_FAILED',
    'Exec credential provider must output JSON {"value":"<jwt>"} or a raw JWT string',
    502
  );
}

/**
 * Create a @larksuiteoapi/node-sdk-compatible `ClientAssertionProvider`
 * from a bot's `LarkClientAssertionConfig`.
 */
export function createClientAssertionProvider(
  appId: string,
  config: LarkClientAssertionConfig,
  options: {
    onWarning?: (message: string) => void;
    env?: NodeJS.ProcessEnv;
  } = {}
): LarkClientAssertionProvider {
  const warnedPaths = new Set<string>();

  if (config.type === 'private_key') {
    return {
      async retrieveToken(aud: string, retrieveOptions?: { signal?: AbortSignal }): Promise<LarkClientAssertionToken> {
        const signal = retrieveOptions?.signal;
        signal?.throwIfAborted();
        let pem = config.privateKeyPem;
        if (!pem && config.privateKeyPath) {
          if (process.platform !== 'win32' && !warnedPaths.has(config.privateKeyPath)) {
            try {
              const info = await stat(config.privateKeyPath);
              if ((info.mode & 0o077) !== 0) {
                warnedPaths.add(config.privateKeyPath);
                options.onWarning?.(
                  `Lark private key file ${config.privateKeyPath} has overly permissive permissions; recommend chmod 600.`
                );
              }
            } catch {
              // Handled below when reading the file.
            }
          }
          signal?.throwIfAborted();
          try {
            pem = await readFile(config.privateKeyPath, { encoding: 'utf8', ...(signal ? { signal } : {}) });
          } catch (error) {
            if (signal?.aborted) throw error;
            throw new LarkServiceError(
              'LARK_ASSERTION_FAILED',
              `Failed to read Lark private key file ${config.privateKeyPath}: ${error instanceof Error ? error.message : String(error)}`,
              502
            );
          }
        }
        if (!pem?.trim()) {
          throw new LarkServiceError('LARK_ASSERTION_FAILED', 'Private key PEM is empty', 502);
        }
        const value = signClientAssertionJwt({
          appId,
          aud,
          privateKeyPem: pem,
          ...(config.keyId ? { keyId: config.keyId } : {}),
          ...(config.algorithm ? { algorithm: config.algorithm } : {}),
          ...(config.ttlSeconds ? { ttlSeconds: config.ttlSeconds } : {})
        });
        return { value };
      }
    };
  }

  return {
    async retrieveToken(aud: string, retrieveOptions?: { signal?: AbortSignal }): Promise<LarkClientAssertionToken> {
      const signal = retrieveOptions?.signal;
      signal?.throwIfAborted();
      const normalizedAud = aud.trim();
      if (!normalizedAud || /[\s\r\n\0]/.test(normalizedAud)) {
        throw new LarkServiceError('LARK_ASSERTION_INVALID', `Invalid assertion audience: ${aud}`, 400);
      }
      const timeoutMs = config.timeoutMs ?? defaultLarkExecTimeoutMs;
      const args = [...(config.args ?? [])];
      const baseEnv = options.env ?? process.env;
      const stdout = await new Promise<string>((resolve, reject) => {
        execFile(
          config.command,
          args,
          {
            shell: false,
            timeout: timeoutMs,
            maxBuffer: MAX_EXEC_STDOUT_BYTES,
            windowsHide: true,
            ...(signal ? { signal } : {}),
            env: {
              ...baseEnv,
              LARK_ASSERTION_AUD: normalizedAud,
              LARK_APP_ID: appId
            }
          },
          (error, out, errOut) => {
            if (error) {
              if (signal?.aborted) {
                reject(error);
                return;
              }
              const errRecord = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
              const timedOut = errRecord.killed && (errRecord.signal === 'SIGTERM' || errRecord.signal === 'SIGKILL');
              const stderrSnippet = redactLarkCredentials(String(errOut ?? '').trim()).slice(0, 300);
              const detail = timedOut
                ? `timed out after ${timeoutMs}ms`
                : stderrSnippet || redactLarkCredentials(error.message);
              reject(new LarkServiceError('LARK_ASSERTION_FAILED', `Exec credential provider failed: ${detail}`, 502));
              return;
            }
            resolve(String(out ?? ''));
          }
        );
      });
      return parseExecAssertionOutput(stdout);
    }
  };
}

/**
 * Exchange a ClientAssertion for a Feishu/Lark self-built app tenant access token
 * at `POST <oauthBaseUrl>/oauth/v3/token` (or GDPR proxy URL from `targetInfo`).
 *
 * Matches @larksuiteoapi/node-sdk TokenManager.getTenantTokenByClientAssertion():
 * - `grant_type`: `urn:ietf:params:oauth:grant-type:jwt-bearer`
 * - `client_assertion_type`: `urn:ietf:params:oauth:client-assertion-type:jwt-bearer`
 * - Parses top-level `{ access_token, expires_in }` without requiring `code === 0`.
 */
export async function exchangeClientAssertionForTenantToken(input: {
  appId: string;
  domain: string;
  oauthBaseUrl?: string;
  provider: LarkClientAssertionProvider;
  fetcher: typeof globalThis.fetch;
  signal?: AbortSignal;
}): Promise<{ accessToken: string; expiresAt: number }> {
  const oauthBaseUrl = resolveOauthBaseUrl({ domain: input.domain, oauthBaseUrl: input.oauthBaseUrl });
  const aud = extractAudFromUrl(oauthBaseUrl);

  const controller = new AbortController();
  const signal = input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal;
  try {
    return await abortable((async () => {
      signal.throwIfAborted();
      let assertion: LarkClientAssertionToken;
      try {
        assertion = await input.provider.retrieveToken(aud, { signal });
      } catch (error) {
        if (signal.aborted) throw error;
        if (error instanceof LarkServiceError) throw error;
        throw new LarkServiceError(
          'LARK_ASSERTION_FAILED',
          `Client assertion provider failed: ${redactLarkCredentials(error instanceof Error ? error.message : String(error))}`,
          502
        );
      }
      const assertionValue = typeof assertion?.value === 'string' ? assertion.value.trim() : '';
      if (!assertionValue) {
        throw new LarkServiceError('LARK_ASSERTION_FAILED', 'Client assertion token is empty', 502);
      }

      let url = `${oauthBaseUrl}${OAUTH_TOKEN_URI}`;
      const headers: Record<string, string> = { 'content-type': 'application/json; charset=utf-8' };
      if (assertion.targetInfo) {
        url = buildProxyUrl(assertion.targetInfo, OAUTH_TOKEN_URI);
        headers[X_TARGET_SERVICE] = aud;
      }

      signal.throwIfAborted();
      const response = await input.fetcher(url, {
        method: 'POST',
        headers,
        signal,
        body: JSON.stringify({
          grant_type: GRANT_TYPE_JWT_BEARER,
          client_assertion_type: CLIENT_ASSERTION_TYPE_JWT_BEARER,
          client_assertion: assertionValue,
          client_id: input.appId
        })
      });
      const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
      const hasUpstreamErrorCode = payload.code !== undefined && payload.code !== 0 && String(payload.code) !== '0';
      if (!response.ok || payload.error || hasUpstreamErrorCode) {
        const message = String(
          payload.error_description
          || payload.error
          || payload.msg
          || payload.message
          || `${response.status} ${response.statusText}`
        );
        throw new LarkServiceError(
          'LARK_OPENAPI_ERROR',
          `Lark OAuth client assertion token exchange failed: ${redactLarkCredentials(message)} (code: ${payload.code ?? payload.error ?? 'HTTP_ERROR'})`,
          502,
          {
            ...(payload.code !== undefined ? { upstreamCode: payload.code } : {}),
            httpStatus: response.status
          }
        );
      }
      const accessToken = typeof payload.access_token === 'string' ? payload.access_token.trim() : '';
      if (!accessToken) {
        throw new LarkServiceError('INVALID_LARK_RESPONSE', 'Lark OAuth token response did not include access_token', 502);
      }
      const rawExpiresIn = Number(payload.expires_in);
      const expiresIn = Number.isFinite(rawExpiresIn) && rawExpiresIn > 0 ? rawExpiresIn : 7200;
      const effectiveSeconds = expiresIn > 180 ? expiresIn - 180 : Math.max(30, Math.floor(expiresIn / 2));
      return {
        accessToken,
        expiresAt: Date.now() + effectiveSeconds * 1000
      };
    })(), signal);
  } catch (error) {
    if (signal.aborted) throw new LarkServiceError('LARK_TIMEOUT', '飞书请求超时，请稍后重试。', 504);
    if (error instanceof LarkServiceError) throw error;
    throw new LarkServiceError(
      'LARK_NETWORK_ERROR',
      `Lark OAuth token request failed: ${redactLarkCredentials(error instanceof Error ? error.message : String(error))}`,
      502
    );
  }
}

/**
 * Convert a persisted/partial bot config into `LarkBotConfigInput` so callers
 * never need to hand-assemble `{ appId, appSecret }` or branch on `authMode`.
 */
export function toLarkBotAuthInput(
  config: LarkBotAuthFields,
  overrideBaseUrl?: string
): {
  appId: string;
  authMode: LarkAuthMode;
  appSecret?: string;
  clientAssertion?: LarkClientAssertionConfig;
  domain?: string;
  oauthBaseUrl?: string;
  baseUrl?: string;
} {
  const authMode = resolveLarkAuthMode(config.authMode);
  const resolvedDomain = overrideBaseUrl?.trim() || config.domain?.trim() || undefined;
  return {
    appId: config.appId,
    authMode,
    ...(config.appSecret ? { appSecret: config.appSecret } : {}),
    ...(authMode === 'client_assertion' && config.clientAssertion ? { clientAssertion: config.clientAssertion } : {}),
    ...(resolvedDomain ? { domain: resolvedDomain } : {}),
    ...(config.oauthBaseUrl ? { oauthBaseUrl: config.oauthBaseUrl } : {}),
    ...(resolvedDomain ? { baseUrl: resolvedDomain } : {})
  };
}

/**
 * Deterministic SHA-256 fingerprint of all fields affecting a bot's auth / connection identity.
 * Used by listener reconnect detection and agent-tools client/identity cache invalidation.
 */
export function larkCredentialFingerprint(config: LarkBotAuthFields): string {
  const authMode = resolveLarkAuthMode(config.authMode);
  const material = JSON.stringify({
    appId: config.appId,
    authMode,
    appSecret: authMode === 'app_secret' ? (config.appSecret ?? '') : '',
    clientAssertion: authMode === 'client_assertion' ? (config.clientAssertion ?? null) : null,
    domain: config.domain ?? '',
    oauthBaseUrl: config.oauthBaseUrl ?? ''
  });
  return createHash('sha256').update(material).digest('hex');
}

/** Collect raw secrets from a bot config for log/error redaction. */
export function collectLarkSecrets(config?: Pick<LarkBotAuthFields, 'appSecret' | 'clientAssertion'>): string[] {
  const secrets: string[] = [];
  if (config?.appSecret) secrets.push(config.appSecret);
  if (config?.clientAssertion?.type === 'private_key' && config.clientAssertion.privateKeyPem) {
    secrets.push(config.clientAssertion.privateKeyPem);
  }
  return secrets;
}

/** Redact Lark app secrets, client assertions, private key PEM blocks, and JWT tokens from text. */
export function redactLarkCredentials(message: string, secrets: readonly (string | undefined)[] = []): string {
  let redacted = message
    .replace(PRIVATE_KEY_BLOCK_RE, '[REDACTED_PRIVATE_KEY]')
    .replace(/(app_secret|client_assertion|ClientAssertion|private_key_pem|privateKeyPem)(["'\s:=]+)[^"',}\s]+/gi, '$1$2[redacted]')
    .replace(INLINE_JWT_RE, '[redacted_jwt]');
  for (const secret of secrets) {
    if (secret) redacted = redacted.split(secret).join('[redacted]');
  }
  return redacted;
}
