import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { callDaemon, callDaemonRaw, DaemonCallError, requireDaemon } from './session-cli.js';

export const API_HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type ApiHttpMethod = (typeof API_HTTP_METHODS)[number];

export interface ApiCliOptions {
  method?: string;
  data?: string;
  dataFile?: string;
  timeoutMs?: string | number;
  compact?: boolean;
  raw?: boolean;
}

export interface ApiCliDependencies {
  /** 测试时指定独立 daemon 目录；CLI 不暴露。 */
  daemonDir?: string;
  /** 测试时覆盖文件读取基准目录。 */
  cwd?: string;
  /** 测试时注入文件读取。 */
  readFile?: (filePath: string) => string;
  /** 测试时注入 stdin 读取。 */
  readStdin?: () => string;
}

export interface ParsedApiRequest {
  method: ApiHttpMethod;
  path: string;
  body?: unknown;
  timeoutMs: number;
  compact: boolean;
  raw: boolean;
}

const DEFAULT_API_TIMEOUT_MS = 15_000;
const METHOD_SET = new Set<string>(API_HTTP_METHODS);
const LOOKS_LIKE_HTTP_METHOD = /^[A-Za-z]+$/;

export function normalizeApiMethod(raw: string): ApiHttpMethod | undefined {
  const upper = raw.trim().toUpperCase();
  return METHOD_SET.has(upper) ? (upper as ApiHttpMethod) : undefined;
}

/**
 * 校验 API 相对路径：
 * - 只允许以 `/api/` 开头的相对路径；
 * - 拒绝完整 URL、协议相对路径（`//`）、反斜杠、控制字符/空白、`#` 片段、以及原始或编码后的 `..` 路径穿越段；
 * - 使用 WHATWG URL 规范化做二次边界核验，防止 SSRF 或逃逸出 `/api/` 命名空间。
 */
export function validateApiPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error('API 路径不能为空，必须以 /api/ 开头。');
  }
  if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) {
    throw new Error('API 路径不能包含空白或控制字符。');
  }
  if (trimmed.includes('#')) {
    throw new Error('API 路径不能包含 # 片段标识。');
  }
  if (/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed) || trimmed.startsWith('//')) {
    throw new Error('仅允许本地相对路径（以 /api/ 开头），不允许完整 URL 或协议相对路径。');
  }
  if (!trimmed.startsWith('/api/')) {
    throw new Error(`API 路径必须以 /api/ 开头，收到：${trimmed}`);
  }

  const queryIndex = trimmed.indexOf('?');
  const pathname = queryIndex >= 0 ? trimmed.slice(0, queryIndex) : trimmed;
  if (pathname.includes('\\') || /%5c/i.test(pathname)) {
    throw new Error('API 路径不能包含反斜杠。');
  }

  const hasDotDotSegment = (value: string) => value.split('/').some(segment => segment === '..');
  if (hasDotDotSegment(pathname)) {
    throw new Error('API 路径不能包含路径穿越段（..）。');
  }

  let decodedPathname: string;
  try {
    decodedPathname = decodeURIComponent(pathname);
  } catch {
    throw new Error('API 路径包含非法的百分号编码。');
  }
  if (decodedPathname.includes('\\') || hasDotDotSegment(decodedPathname)) {
    throw new Error('API 路径不能包含路径穿越段（..）或反斜杠。');
  }

  const sentinel = 'http://agentdock.local';
  let parsed: URL;
  try {
    parsed = new URL(trimmed, sentinel);
  } catch {
    throw new Error('API 路径格式不合法。');
  }
  if (parsed.origin !== sentinel || !parsed.pathname.startsWith('/api/')) {
    throw new Error('API 路径必须保持在本地 /api/ 命名空间内。');
  }

  return trimmed;
}

export function parseApiTimeoutMs(raw?: string | number): number {
  if (raw === undefined || raw === '') return DEFAULT_API_TIMEOUT_MS;
  const text = typeof raw === 'number' ? String(raw) : raw.trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`--timeout-ms 必须是正整数毫秒数，收到：${String(raw)}`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`--timeout-ms 必须是正整数毫秒数，收到：${String(raw)}`);
  }
  return value;
}

function defaultReadFile(filePath: string): string {
  return readFileSync(filePath, 'utf8');
}

function defaultReadStdin(): string {
  return readFileSync(0, 'utf8');
}

function readJsonPayload(
  sourceLabel: string,
  readRaw: () => string
): unknown {
  let raw: string;
  try {
    raw = readRaw();
  } catch (error) {
    throw new Error(`无法读取请求体（${sourceLabel}）：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!raw.trim()) {
    throw new Error(`请求体为空（${sourceLabel}），无法解析为 JSON。`);
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    throw new Error(`请求体不是合法 JSON（${sourceLabel}）：${error instanceof Error ? error.message : String(error)}`);
  }
}

function parseApiBody(options: ApiCliOptions, deps: ApiCliDependencies): { hasBody: boolean; body?: unknown } {
  const hasData = options.data !== undefined;
  const hasDataFile = options.dataFile !== undefined;
  if (hasData && hasDataFile) {
    throw new Error('不能同时使用 -d/--data 和 --data-file。');
  }
  if (!hasData && !hasDataFile) {
    return { hasBody: false };
  }

  const cwd = deps.cwd ?? process.cwd();
  const readFile = deps.readFile ?? defaultReadFile;
  const readStdin = deps.readStdin ?? defaultReadStdin;

  if (hasDataFile) {
    const fileArg = options.dataFile!.trim();
    if (!fileArg) throw new Error('--data-file 不能为空。');
    if (fileArg === '-') {
      return { hasBody: true, body: readJsonPayload('stdin', readStdin) };
    }
    const target = resolve(cwd, fileArg);
    return { hasBody: true, body: readJsonPayload(fileArg, () => readFile(target)) };
  }

  const dataArg = options.data!;
  if (dataArg === '-') {
    return { hasBody: true, body: readJsonPayload('stdin', readStdin) };
  }
  if (dataArg.startsWith('@')) {
    const fileArg = dataArg.slice(1).trim();
    if (!fileArg) throw new Error('-d @file 必须指定文件路径。');
    const target = resolve(cwd, fileArg);
    return { hasBody: true, body: readJsonPayload(fileArg, () => readFile(target)) };
  }
  return { hasBody: true, body: readJsonPayload('--data', () => dataArg) };
}

/** 解析位置参数、HTTP 方法、路径、请求体与输出选项；与网络调用解耦，便于单元测试。 */
export function resolveApiRequest(
  methodOrPath: string,
  secondArg?: string,
  options: ApiCliOptions = {},
  deps: ApiCliDependencies = {}
): ParsedApiRequest {
  if (options.compact && options.raw) {
    throw new Error('--compact 与 --raw 不能同时使用。');
  }

  const first = methodOrPath.trim();
  if (!first) {
    throw new Error('缺少 API 路径。用法：agent-dock api [METHOD] </api/...>');
  }

  let positionalMethod: ApiHttpMethod | undefined;
  let rawPath: string;

  if (secondArg !== undefined) {
    const parsedFirst = normalizeApiMethod(first);
    if (!parsedFirst) {
      throw new Error(`不支持的 HTTP 方法：${first}（仅支持 ${API_HTTP_METHODS.join('、')}）。`);
    }
    positionalMethod = parsedFirst;
    rawPath = secondArg;
  } else {
    const parsedFirst = normalizeApiMethod(first);
    if (parsedFirst) {
      throw new Error(`缺少 API 路径。用法：agent-dock api ${parsedFirst} </api/...>`);
    }
    if (LOOKS_LIKE_HTTP_METHOD.test(first)) {
      throw new Error(`不支持的 HTTP 方法或非法路径：${first}（方法仅支持 ${API_HTTP_METHODS.join('、')}，路径必须以 /api/ 开头）。`);
    }
    rawPath = first;
  }

  let flagMethod: ApiHttpMethod | undefined;
  if (options.method !== undefined) {
    flagMethod = normalizeApiMethod(options.method);
    if (!flagMethod) {
      throw new Error(`不支持的 HTTP 方法：${options.method}（仅支持 ${API_HTTP_METHODS.join('、')}）。`);
    }
  }

  if (positionalMethod && flagMethod && positionalMethod !== flagMethod) {
    throw new Error(`HTTP 方法冲突：位置参数为 ${positionalMethod}，但 --method 指定为 ${flagMethod}。`);
  }

  const path = validateApiPath(rawPath);
  const timeoutMs = parseApiTimeoutMs(options.timeoutMs);
  const { hasBody, body } = parseApiBody(options, deps);

  const method: ApiHttpMethod = positionalMethod ?? flagMethod ?? (hasBody ? 'POST' : 'GET');
  if (method === 'GET' && hasBody) {
    throw new Error('GET 请求不支持携带请求体（请使用 POST/PUT/PATCH/DELETE 或移除 -d/--data-file）。');
  }

  return {
    method,
    path,
    ...(hasBody ? { body } : {}),
    timeoutMs,
    compact: Boolean(options.compact),
    raw: Boolean(options.raw)
  };
}

function extractDaemonTokens(state: { webConsoleUrl?: string; address?: string }): string[] {
  const tokens: string[] = [];
  for (const candidate of [state.webConsoleUrl, state.address]) {
    if (!candidate) continue;
    try {
      const parsed = new URL(candidate);
      const token = parsed.searchParams.get('t');
      if (token) {
        tokens.push(token);
        const encoded = encodeURIComponent(token);
        if (encoded !== token) tokens.push(encoded);
      }
    } catch { /* ignore invalid URL */ }
  }
  return tokens;
}

/** 脱敏所有潜在 daemon 凭证，确保任何错误消息都不会泄露 token、?t=、cookie 或 webConsoleUrl。 */
export function redactDaemonSecrets(text: string, knownTokens: readonly string[] = []): string {
  let sanitized = text;
  for (const token of knownTokens) {
    if (token) {
      sanitized = sanitized.split(token).join('[REDACTED]');
    }
  }
  sanitized = sanitized
    .replace(/[?&]t=[^&\s"'<>]+/gi, '[REDACTED]')
    .replace(/\bagentdock_web=[^;\s"'<>]+/gi, '[REDACTED]')
    .replace(/\bagentdock_web\b/gi, '[REDACTED]')
    .replace(/\bwebConsoleUrl\b/gi, '[REDACTED]');
  return sanitized;
}

function formatApiError(error: unknown, knownTokens: readonly string[]): Error {
  if (error instanceof DaemonCallError) {
    const codePart = error.code ? ` [${redactDaemonSecrets(error.code, knownTokens)}]` : '';
    const message = redactDaemonSecrets(error.message, knownTokens);
    return new Error(`HTTP ${error.statusCode}${codePart}: ${message}`);
  }
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return new Error(`请求 daemon 超时：${redactDaemonSecrets(error.message, knownTokens)}`);
  }
  const raw = error instanceof Error ? error.message : String(error);
  return new Error(redactDaemonSecrets(raw, knownTokens));
}

export async function runApiCommand(
  methodOrPath: string,
  secondArg?: string,
  options: ApiCliOptions = {},
  deps: ApiCliDependencies = {}
): Promise<string> {
  const request = resolveApiRequest(methodOrPath, secondArg, options, deps);
  const state = requireDaemon(deps.daemonDir);
  const knownTokens = extractDaemonTokens(state);

  try {
    if (request.raw) {
      const response = await callDaemonRaw(
        state,
        request.path,
        request.method,
        request.body,
        { timeoutMs: request.timeoutMs }
      );
      return response.text;
    }

    const result = await callDaemon<unknown>(
      state,
      request.path,
      request.method,
      request.body,
      { timeoutMs: request.timeoutMs }
    );
    return request.compact
      ? `${JSON.stringify(result)}\n`
      : `${JSON.stringify(result, null, 2)}\n`;
  } catch (error) {
    throw formatApiError(error, knownTokens);
  }
}
