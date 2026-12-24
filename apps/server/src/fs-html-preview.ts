import type { FastifyInstance } from 'fastify';
import { realpathSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import type { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import { RuntimeError } from '@agent-dock/agent-dock-shared';
import {
  allowedReadRoots,
  isBinaryBuffer,
  isRealPathWithinRoots,
  isSensitivePath,
  maxTextPreviewBytes,
  resolveExistingInside,
  WorkspacePathError
} from './fs-paths.js';
import type { FsRoutesOptions } from './fs-routes.js';

const HTML_EXTENSION_RE = /\.html?$/i;

/** 判断文件名是否为 HTML 文件（.html / .htm，大小写不敏感）。 */
export function isHtmlFilename(name: string): boolean {
  return HTML_EXTENSION_RE.test(name.trim());
}

/**
 * 构造服务端直出 HTML 沙箱响应的 Content-Security-Policy 头：
 * - 强制启用 `sandbox` 且**绝不包含 `allow-same-origin`**，确保即使作为独立标签页打开也处于 opaque origin (`null`)，
 *   无法访问主应用的 Cookie、localStorage、sessionStorage、DOM 或同源 `/api/*`；
 * - 默认允许内联脚本与内联样式以支撑单文件交互演示，禁止所有外连（connect-src 'none'）、表单提交（form-action 'none'）、
 *   外部脚本/样式、base-uri 劫持、object/embed 与嵌套子 frame；
 * - 当 `allowScripts` 为 false 时进一步移除 `allow-scripts` 并将 `script-src` 收紧为 `'none'`。
 */
export function buildHtmlPreviewCspHeader(options: { allowScripts: boolean }): string {
  const sandboxDirective = options.allowScripts ? 'sandbox allow-scripts' : 'sandbox';
  const scriptDirective = options.allowScripts ? "script-src 'unsafe-inline'" : "script-src 'none'";
  return [
    sandboxDirective,
    "default-src 'none'",
    scriptDirective,
    "style-src 'unsafe-inline'",
    'img-src data: blob:',
    'media-src data: blob:',
    'font-src data:',
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    "child-src 'none'",
    "frame-ancestors 'self'"
  ].join('; ');
}

function badHtmlPreviewPath(error: unknown): never {
  if (error instanceof RuntimeError) throw error;
  if (error instanceof WorkspacePathError) throw new RuntimeError('INVALID_PATH', error.message, 400);
  if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') throw new RuntimeError('PATH_NOT_FOUND', '路径不存在', 404);
  if ((error as NodeJS.ErrnoException)?.code === 'ENOTDIR') throw new RuntimeError('NOT_A_DIRECTORY', '目标不是目录', 400);
  throw error;
}

/**
 * 独立的 HTML 安全直出预览路由（供「在新标签页中以隔离源打开」与外部预览入口复用）：
 * - 严格复用与 /fs/read 一致的分层路径安全（session 分享仅限 cwd + 本会话 uploads、realpath 防 symlink 逃逸、全角色敏感文件黑名单）；
 * - 仅允许 .html / .htm 文本文件且受 1MB 上限与二进制嗅探保护；
 * - 强制附带 `Content-Security-Policy: sandbox ...`（不含 `allow-same-origin`）、`X-Content-Type-Options: nosniff`、
 *   `Referrer-Policy: no-referrer`、`Cross-Origin-Opener-Policy: same-origin` 与 `Cache-Control: private, no-store`。
 */
export async function registerFsHtmlPreviewRoute(
  app: FastifyInstance,
  runtime: AgentDockRuntime,
  options: FsRoutesOptions = {}
): Promise<void> {
  app.get<{ Params: { id: string }; Querystring: { path?: string; scripts?: string } }>(
    '/api/sessions/:id/fs/preview-html',
    async (request, reply) => {
      const session = await runtime.getSession(request.params.id);
      if (!session) throw new RuntimeError('SESSION_NOT_FOUND', 'Session not found', 404);
      if (session.sshHost) {
        throw new RuntimeError('REMOTE_SESSION_UNSUPPORTED', `SSH 远端会话（${session.sshHost}）暂不支持本机文件预览`, 400);
      }

      const userPath = request.query.path;
      if (!userPath) throw new RuntimeError('INVALID_PATH', '缺少 path 参数', 400);

      const homeDir = options.homeDir ?? homedir();
      const expandedPath = userPath === '~'
        ? homeDir
        : userPath.startsWith('~/')
          ? join(homeDir, userPath.slice(2))
          : userPath;

      if (isSensitivePath(userPath) || isSensitivePath(expandedPath)) {
        throw new RuntimeError('SENSITIVE_FILE_BLOCKED', '禁止预览或下载敏感文件', 403);
      }

      const claim = (request as unknown as { webClaim?: { kind: 'master' | 'session' } }).webClaim;
      const role: 'master' | 'session' = claim?.kind === 'session' ? 'session' : 'master';
      const sessionRoots = role === 'session'
        ? allowedReadRoots({
            role,
            cwd: session.cwd,
            sessionId: request.params.id,
            ...(options.homeDir ? { homeDir: options.homeDir } : {}),
            ...(options.tempDir ? { tempDir: options.tempDir } : {}),
            ...(options.extraMasterRoots ? { extraMasterRoots: options.extraMasterRoots } : {})
          })
        : undefined;

      let realCwd: string | undefined;
      try { realCwd = realpathSync(session.cwd); }
      catch { /* cwd 不存在时退回绝对路径校验 */ }

      let resolved: { absolute: string; relative: string };
      try {
        if (isAbsolute(expandedPath)) {
          const realTarget = realpathSync(expandedPath);
          if (role === 'session' && !isRealPathWithinRoots(realTarget, sessionRoots ?? [])) {
            throw new RuntimeError('FORBIDDEN', '会话分享链接只能预览该会话工作区及上传目录内的文件', 403);
          }
          let rel = expandedPath;
          if (realCwd && (realTarget === realCwd || realTarget.startsWith(`${realCwd}${sep}`))) {
            rel = relative(realCwd, realTarget);
          }
          resolved = { absolute: realTarget, relative: rel };
        } else {
          resolved = resolveExistingInside(session.cwd, expandedPath);
        }
      } catch (error) {
        badHtmlPreviewPath(error);
      }

      if (isSensitivePath(resolved.absolute)) {
        throw new RuntimeError('SENSITIVE_FILE_BLOCKED', '禁止预览或下载敏感文件', 403);
      }

      let info;
      try { info = await stat(resolved.absolute); }
      catch (error) { badHtmlPreviewPath(error); }

      if (!info.isFile()) {
        throw new RuntimeError('NOT_A_FILE', '目标不是文件', 400);
      }

      const filename = basename(resolved.absolute);
      if (!isHtmlFilename(filename)) {
        throw new RuntimeError('UNSUPPORTED_PREVIEW', '仅支持预览 .html / .htm 文件', 415);
      }

      if (info.size > maxTextPreviewBytes) {
        throw new RuntimeError('FILE_TOO_LARGE', `HTML 文件超过 1MB 预览上限（实际 ${info.size} 字节），请查看源码或下载`, 415);
      }

      const buffer = await readFile(resolved.absolute);
      if (isBinaryBuffer(buffer)) {
        throw new RuntimeError('BINARY_FILE', '检测到二进制文件内容，暂不支持 HTML 预览', 415);
      }

      const allowScripts = request.query.scripts !== '0' && request.query.scripts !== 'false';
      reply.header('Content-Type', 'text/html; charset=utf-8');
      reply.header('Content-Security-Policy', buildHtmlPreviewCspHeader({ allowScripts }));
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('Referrer-Policy', 'no-referrer');
      reply.header('Cross-Origin-Opener-Policy', 'same-origin');
      reply.header('Cache-Control', 'private, no-store');
      return reply.send(buffer);
    }
  );
}
