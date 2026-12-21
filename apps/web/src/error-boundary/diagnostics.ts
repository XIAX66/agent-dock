import type { Locale } from '@agent-dock/agent-dock-shared';

declare const __AGENTDOCK_WEB_VERSION__: string | undefined;

export type ErrorBoundaryVariant = 'root' | 'section' | 'inline';
export type ErrorCategory = 'chunk-mismatch' | 'render-error' | 'bootstrap-error';

export const APP_WEB_VERSION: string =
  typeof __AGENTDOCK_WEB_VERSION__ === 'string' && __AGENTDOCK_WEB_VERSION__.trim()
    ? __AGENTDOCK_WEB_VERSION__.trim()
    : 'dev';

const SENSITIVE_QUERY_KEYS = new Set([
  't',
  'token',
  'access_token',
  'accesstoken',
  'auth',
  'auth_token',
  'api_key',
  'apikey',
  'key',
  'secret',
  'password',
  'pwd',
  'pass',
  'sig',
  'signature',
  'session_token',
  'sessiontoken',
  'code',
  'jwt'
]);

const QUERY_PARAM_SECRET_RE =
  /([?&#])(t|token|access_token|accesstoken|auth|auth_token|api[_-]?key|key|secret|password|pwd|pass|sig|signature|session[_-]?token|code|jwt)=([^&#\s"'<>)]*)/gi;

const BEARER_TOKEN_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi;
const BASIC_TOKEN_RE = /\b(Basic\s+)[A-Za-z0-9+/=]{6,}/gi;
const SIGNED_TOKEN_RE = /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9._-]{6,}/g;
const PREFIXED_KEY_RE = /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|cli|xox[baprs])[-_][A-Za-z0-9._-]{8,}\b/g;

const CHUNK_ERROR_PATTERNS: readonly RegExp[] = [
  /ChunkLoadError/i,
  /Loading chunk [\w-]+ failed/i,
  /Loading CSS chunk [\w-]+ failed/i,
  /Failed to fetch dynamically imported module/i,
  /error loading dynamically imported module/i,
  /Importing a module script failed/i,
  /Unable to preload CSS/i,
  /Failed to load module script/i,
  /dynamically imported module.*(?:404|failed|network)/i
];

export function normalizeError(input: unknown): Error {
  if (input instanceof Error) return input;
  if (typeof input === 'string' && input.trim()) return new Error(input);
  if (input && typeof input === 'object') {
    const maybeMessage = (input as { message?: unknown }).message;
    const maybeName = (input as { name?: unknown }).name;
    if (typeof maybeMessage === 'string' && maybeMessage.trim()) {
      const err = new Error(maybeMessage);
      if (typeof maybeName === 'string' && maybeName.trim()) err.name = maybeName;
      const maybeStack = (input as { stack?: unknown }).stack;
      if (typeof maybeStack === 'string') err.stack = maybeStack;
      return err;
    }
    try {
      return new Error(JSON.stringify(input));
    } catch {
      return new Error(String(input));
    }
  }
  return new Error('Unknown error');
}

export function isChunkLoadError(input: unknown): boolean {
  if (!input) return false;
  if (typeof input === 'string') {
    return CHUNK_ERROR_PATTERNS.some(pattern => pattern.test(input));
  }
  const err = input instanceof Error ? input : normalizeError(input);
  if (err.name === 'ChunkLoadError') return true;
  const combined = `${err.name}: ${err.message}\n${err.stack ?? ''}`;
  if (CHUNK_ERROR_PATTERNS.some(pattern => pattern.test(combined))) return true;
  if (/\/assets\/[^/\s]+\.(?:m?js|css)\b/i.test(combined) && /(?:404|failed|network|load|fetch|import)/i.test(combined)) {
    return true;
  }
  return false;
}

export function redactSensitiveText(input: string): string {
  if (!input) return '';
  return input
    .replace(QUERY_PARAM_SECRET_RE, '$1$2=[REDACTED]')
    .replace(BEARER_TOKEN_RE, '$1[REDACTED]')
    .replace(BASIC_TOKEN_RE, '$1[REDACTED]')
    .replace(SIGNED_TOKEN_RE, '[REDACTED_TOKEN]')
    .replace(PREFIXED_KEY_RE, '[REDACTED_KEY]');
}

export function redactUrl(rawUrl: string): string {
  if (!rawUrl) return '/';
  try {
    const parsed = new URL(rawUrl, 'http://agent-dock.local');
    const isAbsolute = /^[a-z][a-z0-9+.-]*:\/\//i.test(rawUrl);
    const params = new URLSearchParams(parsed.search);
    const cleanedEntries: string[] = [];
    for (const [k, v] of params.entries()) {
      if (SENSITIVE_QUERY_KEYS.has(k.toLowerCase())) {
        cleanedEntries.push(`${encodeURIComponent(k)}=[REDACTED]`);
      } else {
        cleanedEntries.push(`${encodeURIComponent(k)}=${encodeURIComponent(redactSensitiveText(v))}`);
      }
    }
    const query = cleanedEntries.length ? `?${cleanedEntries.join('&')}` : '';
    const hash = parsed.hash ? redactSensitiveText(parsed.hash) : '';
    const pathPart = `${parsed.pathname}${query}${hash}`;
    return isAbsolute ? `${parsed.origin}${pathPart}` : pathPart;
  } catch {
    return redactSensitiveText(rawUrl);
  }
}

export function getRedactedCurrentRoute(): string {
  if (typeof window === 'undefined' || !window.location) return '/';
  const raw = `${window.location.pathname || '/'}${window.location.search || ''}${window.location.hash || ''}`;
  return redactUrl(raw);
}

export function resolveSafeLocale(): Locale {
  try {
    if (typeof document !== 'undefined') {
      const htmlLang = document.documentElement?.lang;
      if (htmlLang === 'en-US' || htmlLang?.toLowerCase().startsWith('en')) return 'en-US';
      if (htmlLang === 'zh-CN' || htmlLang?.toLowerCase().startsWith('zh')) return 'zh-CN';
    }
  } catch {
    // ignore
  }
  try {
    if (typeof localStorage !== 'undefined') {
      const pref = localStorage.getItem('agentdock:locale');
      if (pref === 'en-US') return 'en-US';
      if (pref === 'zh-CN') return 'zh-CN';
      const resolved = localStorage.getItem('agentdock:locale-resolved');
      if (resolved === 'en-US') return 'en-US';
      if (resolved === 'zh-CN') return 'zh-CN';
    }
  } catch {
    // ignore
  }
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.language === 'string') {
      return navigator.language.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US';
    }
  } catch {
    // ignore
  }
  return 'zh-CN';
}

export function resolveSafeTheme(): 'light' | 'dark' {
  try {
    if (typeof document !== 'undefined') {
      const theme = document.documentElement?.dataset?.theme;
      if (theme === 'dark' || theme === 'light') return theme;
    }
  } catch {
    // ignore
  }
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem('agentdock:theme');
      if (raw === 'dark') return 'dark';
      if (raw === 'light') return 'light';
    }
  } catch {
    // ignore
  }
  try {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }
  } catch {
    // ignore
  }
  return 'light';
}

function truncateBlock(value: string, maxChars: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n... [truncated ${trimmed.length - maxChars} chars]`;
}

export interface DiagnosticReportInput {
  error: unknown;
  scope: string;
  category: ErrorCategory;
  componentStack?: string;
  route?: string;
  version?: string;
  timestamp?: string;
  viewport?: string;
  theme?: 'light' | 'dark';
  locale?: Locale;
}

export function buildDiagnosticReport(input: DiagnosticReportInput): string {
  const err = normalizeError(input.error);
  const route = redactUrl(input.route ?? getRedactedCurrentRoute());
  const version = input.version ?? APP_WEB_VERSION;
  const timestamp = input.timestamp ?? new Date().toISOString();
  const theme = input.theme ?? resolveSafeTheme();
  const locale = input.locale ?? resolveSafeLocale();
  const viewport =
    input.viewport
    ?? (typeof window !== 'undefined' ? `${window.innerWidth}x${window.innerHeight}` : 'unknown');

  const errorHeader = redactSensitiveText(`${err.name || 'Error'}: ${err.message || 'Unknown error'}`);
  const lines = [
    'AgentDock Diagnostic Report',
    `Time: ${timestamp}`,
    `Version: ${version}`,
    `Scope: ${input.scope}`,
    `Category: ${input.category}`,
    `Route: ${route}`,
    `Environment: ${viewport} | theme=${theme} | locale=${locale}`,
    `Error: ${errorHeader}`
  ];

  const componentStack = input.componentStack ? redactSensitiveText(input.componentStack) : '';
  if (componentStack.trim()) {
    lines.push('', 'Component Stack:', truncateBlock(componentStack, 2000));
  }

  const stack = err.stack ? redactSensitiveText(err.stack) : '';
  if (stack.trim()) {
    lines.push('', 'Stack Trace:', truncateBlock(stack, 2500));
  }

  return lines.join('\n');
}

export async function copyDiagnosticText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to execCommand fallback
  }
  try {
    if (typeof document === 'undefined' || !document.body) return false;
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export function navigateHomeSafely(): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem('agentdock:last-route');
    }
  } catch {
    // ignore storage errors
  }
  if (typeof window !== 'undefined' && window.location) {
    window.location.assign('/');
  }
}

export function isLoopbackHostname(hostname?: string): boolean {
  const host = (hostname ?? (typeof window !== 'undefined' ? window.location?.hostname : '') ?? '').toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}
