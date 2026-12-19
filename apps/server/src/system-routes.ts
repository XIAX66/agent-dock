import type { FastifyInstance } from 'fastify';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { DEFAULT_LOCALE, DEFAULT_LOCALE_PREFERENCE, isLocale, isLocalePreference, type OpenPathRequest } from '@agent-dock/agent-dock-shared';
import type { AutostartService } from './daemon/autostart.js';
import type { KeepAwakeService } from './daemon/keep-awake.js';
import type { LocaleService } from './locale-service.js';
import { discoverSkills } from './skill-catalog.js';
import { openSseStream } from './sse-stream.js';
import { createSystemOpenerService, type SystemOpenerService } from './system-openers.js';

const execFileAsync = promisify(execFile);

export interface SystemRoutesOptions {
  platform?: NodeJS.Platform;
  selectDirectory?: () => Promise<string>;
  selectFile?: () => Promise<string>;
  discoverSkills?: typeof discoverSkills;
  /** 开机自启（macOS launchd）；未提供时接口返回 supported:false。 */
  autostart?: AutostartService;
  /** 运行时永不休眠（macOS caffeinate）；未提供时接口返回 supported:false。 */
  keepAwake?: KeepAwakeService;
  /** 全局界面与飞书卡片语言偏好持久化服务。 */
  locale?: LocaleService;
  /** 本机客户端探测与安全拉起服务（可注入用于单测）。 */
  openers?: SystemOpenerService;
}

async function selectMacDirectory() {
  const { stdout } = await execFileAsync('/usr/bin/osascript', [
    '-e',
    'POSIX path of (choose folder with prompt "选择 Agent 工作区")'
  ], { timeout: 120_000 });
  return stdout.trim().replace(/\/$/, '') || '/';
}

async function selectMacFile() {
  const { stdout } = await execFileAsync('/usr/bin/osascript', [
    '-e',
    'POSIX path of (choose file with prompt "选择要引用的本地文件")'
  ], { timeout: 120_000 });
  return stdout.trim();
}

export async function registerSystemRoutes(
  app: FastifyInstance,
  options: SystemRoutesOptions = {},
  streams?: Set<import('node:http').ServerResponse>
) {
  const platform = options.platform ?? process.platform;
  const supported = platform === 'darwin';
  const openerService = options.openers ?? createSystemOpenerService({ platform });

  const assertMasterLocalOpenerAccess = (request: { headers?: Record<string, unknown> }, reply: import('fastify').FastifyReply): boolean => {
    const claim = (request as { webClaim?: { kind?: string } | null }).webClaim;
    if (claim?.kind === 'session') {
      void reply.code(403).send({ error: { code: 'FORBIDDEN', message: '该链接仅可访问对应会话的受限资源，禁止拉起本机客户端。' } });
      return false;
    }
    const nodeAuth = (request as { nodeAuth?: string }).nodeAuth;
    if (nodeAuth) {
      void reply.code(403).send({ error: { code: 'REMOTE_NODE_UNSUPPORTED', message: '禁止通过跨节点代理拉起远端本机客户端。' } });
      return false;
    }
    return true;
  };
  app.get('/api/system/capabilities', async request => {
    const claim = (request as { webClaim?: { kind?: string } | null }).webClaim;
    const accessKind = claim?.kind === 'session' ? 'session' as const : 'master' as const;
    return {
      platform,
      directoryPicker: supported,
      filePicker: supported,
      workingDirectory: process.cwd(),
      homeDirectory: homedir(),
      accessKind,
      // 会话分享链接不能打开阅读模式；本机 PDF 内容不应经分享访客导出。
      paperReading: accessKind !== 'session'
    };
  });
  app.get('/api/system/locale', async (_request, reply) => {
    reply.header('cache-control', 'no-store');
    if (options.locale) return options.locale.getState();
    return { preference: DEFAULT_LOCALE_PREFERENCE, locale: DEFAULT_LOCALE, configured: false, revision: 0 };
  });
  app.put<{ Body: { preference?: unknown; locale?: unknown } }>('/api/system/locale', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const body = request.body ?? {};
    if (!isLocalePreference(body.preference)) {
      return reply.code(400).send({ error: { code: 'INVALID_LOCALE_REQUEST', message: 'preference must be one of: system, zh-CN, en-US' } });
    }
    if (body.locale !== undefined && !isLocale(body.locale)) {
      return reply.code(400).send({ error: { code: 'INVALID_LOCALE_REQUEST', message: 'locale must be one of: zh-CN, en-US' } });
    }
    if (!options.locale) {
      const preference = body.preference;
      const locale = preference === 'zh-CN' || preference === 'en-US'
        ? preference
        : isLocale(body.locale) ? body.locale : DEFAULT_LOCALE;
      return { preference, locale, configured: true, revision: 1 };
    }
    return options.locale.setLocale(body);
  });
  app.get('/api/system/locale/stream', async (request, reply) => {
    const stream = openSseStream({ request, reply, streams });
    if (stream.isClosed()) return;
    const unsubscribe = options.locale?.subscribe(event => {
      if (stream.isClosed()) return;
      stream.write(`id: ${event.revision}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    });
    if (unsubscribe) stream.onClose(unsubscribe);
  });
  app.get('/api/system/autostart', async () => options.autostart?.status() ?? { supported: false, enabled: false, reason: '当前运行方式不支持' });
  app.put<{ Body: { enabled?: unknown } }>('/api/system/autostart', async (request, reply) => {
    const enabled = request.body?.enabled;
    if (typeof enabled !== 'boolean') return reply.code(400).send({ error: { code: 'INVALID_AUTOSTART_REQUEST', message: 'enabled must be a boolean' } });
    if (!options.autostart) return reply.code(501).send({ error: { code: 'AUTOSTART_UNSUPPORTED', message: '当前运行方式不支持开机自启' } });
    try { return enabled ? await options.autostart.enable() : await options.autostart.disable(); }
    catch (error) { return reply.code(409).send({ error: { code: 'AUTOSTART_FAILED', message: error instanceof Error ? error.message : String(error) } }); }
  });
  app.get('/api/system/keep-awake', async () => options.keepAwake?.status() ?? { supported: false, enabled: false, keepDisplay: false, reason: '当前运行方式不支持' });
  app.put<{ Body: { enabled?: unknown; keepDisplay?: unknown } }>('/api/system/keep-awake', async (request, reply) => {
    const body = request.body ?? {};
    const { enabled, keepDisplay } = body;
    const isBoolean = (value: unknown) => value === undefined || typeof value === 'boolean';
    if (!isBoolean(enabled) || !isBoolean(keepDisplay) || (enabled === undefined && keepDisplay === undefined)) {
      return reply.code(400).send({ error: { code: 'INVALID_KEEP_AWAKE_REQUEST', message: 'enabled / keepDisplay must be booleans' } });
    }
    if (!options.keepAwake) return reply.code(501).send({ error: { code: 'KEEP_AWAKE_UNSUPPORTED', message: '当前运行方式不支持永不休眠' } });
    try {
      return await options.keepAwake.set({
        ...(typeof enabled === 'boolean' ? { enabled } : {}),
        ...(typeof keepDisplay === 'boolean' ? { keepDisplay } : {})
      });
    } catch (error) {
      return reply.code(409).send({ error: { code: 'KEEP_AWAKE_FAILED', message: error instanceof Error ? error.message : String(error) } });
    }
  });
  app.get<{ Querystring: { refresh?: string } }>('/api/system/openers', async (request, reply) => {
    if (!assertMasterLocalOpenerAccess(request, reply)) return;
    reply.header('cache-control', 'no-store');
    const refresh = request.query.refresh === '1' || request.query.refresh === 'true';
    return openerService.getOpeners({ refresh });
  });
  app.post<{ Body: Record<string, unknown> | undefined }>('/api/system/open-path', async (request, reply) => {
    if (!assertMasterLocalOpenerAccess(request, reply)) return;
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send({ error: { code: 'INVALID_OPEN_PATH_REQUEST', message: '请求体必须为 JSON 对象' } });
    }
    if (typeof body.path !== 'string' || !body.path.trim()) {
      return reply.code(400).send({ error: { code: 'INVALID_PATH', message: '缺少 path 参数' } });
    }
    if (body.cwd !== undefined && typeof body.cwd !== 'string') {
      return reply.code(400).send({ error: { code: 'INVALID_OPEN_PATH_REQUEST', message: 'cwd 必须为字符串' } });
    }
    if (body.appId !== undefined && typeof body.appId !== 'string') {
      return reply.code(400).send({ error: { code: 'INVALID_OPEN_PATH_REQUEST', message: 'appId 必须为字符串' } });
    }
    if (body.mode !== undefined && body.mode !== 'open' && body.mode !== 'reveal') {
      return reply.code(400).send({ error: { code: 'INVALID_OPEN_PATH_REQUEST', message: 'mode 必须为 open 或 reveal' } });
    }
    if (body.line !== undefined && (typeof body.line !== 'number' || !Number.isInteger(body.line) || body.line < 1)) {
      return reply.code(400).send({ error: { code: 'INVALID_PATH', message: 'line 必须为正整数' } });
    }
    if (body.column !== undefined && (typeof body.column !== 'number' || !Number.isInteger(body.column) || body.column < 1)) {
      return reply.code(400).send({ error: { code: 'INVALID_PATH', message: 'column 必须为正整数' } });
    }
    const openReq: OpenPathRequest = {
      path: body.path,
      ...(typeof body.cwd === 'string' ? { cwd: body.cwd } : {}),
      ...(typeof body.appId === 'string' ? { appId: body.appId } : {}),
      ...(body.mode === 'open' || body.mode === 'reveal' ? { mode: body.mode } : {}),
      ...(typeof body.line === 'number' ? { line: body.line } : {}),
      ...(typeof body.column === 'number' ? { column: body.column } : {})
    };
    return openerService.openPath(openReq);
  });
  app.get<{ Querystring: { cwd?: string } }>('/api/system/skills', async request => (options.discoverSkills ?? discoverSkills)(request.query.cwd));
  app.post('/api/system/select-directory', async (_request, reply) => {
    if (!supported) return reply.code(501).send({ error: { code: 'DIRECTORY_PICKER_UNSUPPORTED', message: 'The native directory picker is currently available on macOS only' } });
    try {
      const path = await (options.selectDirectory ?? selectMacDirectory)();
      if (!path) return reply.code(409).send({ error: { code: 'DIRECTORY_SELECTION_CANCELLED', message: 'Directory selection was cancelled' } });
      return { path };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/cancel/i.test(message) || /-128/.test(message)) return reply.code(409).send({ error: { code: 'DIRECTORY_SELECTION_CANCELLED', message: 'Directory selection was cancelled' } });
      throw error;
    }
  });
  app.post('/api/system/select-file', async (_request, reply) => {
    if (!supported) return reply.code(501).send({ error: { code: 'FILE_PICKER_UNSUPPORTED', message: 'The native file picker is currently available on macOS only' } });
    try {
      const path = await (options.selectFile ?? selectMacFile)();
      if (!path) return reply.code(409).send({ error: { code: 'FILE_SELECTION_CANCELLED', message: 'File selection was cancelled' } });
      return { path };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/cancel/i.test(message) || /-128/.test(message)) return reply.code(409).send({ error: { code: 'FILE_SELECTION_CANCELLED', message: 'File selection was cancelled' } });
      throw error;
    }
  });
}
