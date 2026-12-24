import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createReadStream, realpathSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import { RuntimeError } from '@agent-dock/agent-dock-shared';
import { computeWeakEtag, matchesIfNoneMatch } from './http-cache.js';
import {
  allowedReadRoots,
  imageMimeForName,
  isBinaryBuffer,
  isRealPathWithinRoots,
  isSensitivePath,
  maxDocumentPreviewBytes,
  maxMediaPreviewBytes,
  maxTextPreviewBytes,
  mediaMimeForName,
  previewKindForName,
  resolveExistingInside,
  WorkspacePathError
} from './fs-paths.js';
import { registerFsHtmlPreviewRoute } from './fs-html-preview.js';

export interface FsListEntry {
  name: string;
  type: 'file' | 'dir';
  size: number;
  mtime: string;
}

export interface FsDirectoryEntry {
  name: string;
  path: string;
  kind: 'directory' | 'file';
  size: number;
  mtime: string;
}

export interface FsRoutesOptions {
  homeDir?: string;
  tempDir?: string;
  extraMasterRoots?: string[];
  /** 目录预览最大返回条数，防止 node_modules 等超大目录卡死接口或前端。 */
  maxDirEntries?: number;
}

const DEFAULT_MAX_DIR_ENTRIES = 500;

function compareEntryName(left: string, right: string): number {
  return left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' });
}

function badPath(error: unknown): never {
  if (error instanceof RuntimeError) throw error;
  if (error instanceof WorkspacePathError) throw new RuntimeError('INVALID_PATH', error.message, 400);
  if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') throw new RuntimeError('PATH_NOT_FOUND', '路径不存在', 404);
  if ((error as NodeJS.ErrnoException)?.code === 'ENOTDIR') throw new RuntimeError('NOT_A_DIRECTORY', '目标不是目录', 400);
  throw error;
}

function contentDispositionAttachment(filename: string): string {
  const safeAscii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

function parseSingleByteRange(rangeHeader: string, totalSize: number): { start: number; end: number } | 'invalid' | undefined {
  if (!rangeHeader.startsWith('bytes=')) return undefined;
  const spec = rangeHeader.slice('bytes='.length).split(',')[0]?.trim();
  if (!spec) return 'invalid';
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match) return 'invalid';
  const [, startText, endText] = match;
  if (!startText && !endText) return 'invalid';
  if (totalSize === 0) return 'invalid';
  if (!startText) {
    const suffixLength = Number(endText);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) return 'invalid';
    const start = Math.max(0, totalSize - suffixLength);
    return { start, end: totalSize - 1 };
  }
  const start = Number(startText);
  const end = endText ? Math.min(Number(endText), totalSize - 1) : totalSize - 1;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || end < start) {
    return 'invalid';
  }
  return { start, end };
}

function sendPrivateCachedJson(
  request: FastifyRequest,
  reply: FastifyReply,
  payload: unknown
): FastifyReply | string {
  const serialized = JSON.stringify(payload);
  const etag = computeWeakEtag(serialized);
  reply.header('ETag', etag);
  reply.header('Cache-Control', 'private, no-cache');
  if (matchesIfNoneMatch(request.headers['if-none-match'], etag)) {
    return reply.code(304).send();
  }
  reply.type('application/json; charset=utf-8');
  return serialized;
}

function statVersionTag(info: { size: bigint; mtimeNs: bigint; ctimeNs: bigint; ino: bigint }): string {
  return `${info.size.toString(16)}:${info.mtimeNs.toString(16)}:${info.ctimeNs.toString(16)}:${info.ino.toString(16)}`;
}

async function resolveReadableTarget(
  request: FastifyRequest<{ Params: { id: string }; Querystring: { path?: string } }>,
  runtime: AgentDockRuntime,
  options: FsRoutesOptions
) {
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
  catch { /* cwd 不存在时退回绝对路径展示。 */ }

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
  } catch (error) { badPath(error); }

  // realpath 后再验一次敏感黑名单，防止工作区/临时目录内用软链指向 .env / ~/.ssh / *.key 等。
  if (isSensitivePath(resolved.absolute)) {
    throw new RuntimeError('SENSITIVE_FILE_BLOCKED', '禁止预览或下载敏感文件', 403);
  }

  let info;
  try { info = await stat(resolved.absolute, { bigint: true }); }
  catch (error) { badPath(error); }

  return { session, role, sessionRoots, realCwd, resolved, info };
}

/**
 * 会话文件浏览与预览路由：
 * - 拦截 SSH 远端会话误走本机文件系统；
 * - 分层访问控制：
 *   - session（分享链接）严格限制在 cwd + 本会话 uploads；
 *   - master（本机控制台所有者）允许通过绝对路径或 ~/ 路径预览/下载本机任意非敏感文件；
 * - realpath 防 symlink 逃逸 + 全角色强制敏感文件黑名单；
 * - SVG raw 响应强制 CSP sandbox + nosniff，支持 ?format=text 源码读取、?download=1 流式下载与音视频 Range 流式预览；
 * - 文本、目录、媒体、PDF 与轻量 /fs/stat 统一采用 `Cache-Control: private, no-cache` + weak ETag / 304 条件校验，
 *   兼顾修改即时可见与未变更零正文传输。
 */
export async function registerFsRoutes(app: FastifyInstance, runtime: AgentDockRuntime, options: FsRoutesOptions = {}): Promise<void> {
  app.get<{ Params: { id: string }; Querystring: { path?: string } }>('/api/sessions/:id/fs/list', async (request, reply) => {
    const session = await runtime.getSession(request.params.id);
    if (!session) throw new RuntimeError('SESSION_NOT_FOUND', 'Session not found', 404);
    if (session.sshHost) {
      throw new RuntimeError('REMOTE_SESSION_UNSUPPORTED', `SSH 远端会话（${session.sshHost}）暂不支持本机文件浏览`, 400);
    }
    const userPath = request.query.path ?? '';
    let resolved;
    try { resolved = resolveExistingInside(session.cwd, userPath); }
    catch (error) { badPath(error); }
    let names: string[];
    try { names = await readdir(resolved.absolute); }
    catch (error) { badPath(error); }
    const entries: FsListEntry[] = [];
    await Promise.all(names.map(async name => {
      // 隐藏噪音目录（依赖/版本控制/agentdock 自身），浏览器树里看它们没有价值。
      if (name === 'node_modules' || name === '.git' || name === '.agentdock') return;
      try {
        const info = await stat(`${resolved.absolute}/${name}`);
        entries.push({ name, type: info.isDirectory() ? 'dir' : 'file', size: info.size, mtime: info.mtime.toISOString() });
      } catch { /* 权限错误/竞态删除：跳过该项。 */ }
    }));
    entries.sort((left, right) => left.type === right.type ? left.name.localeCompare(right.name) : left.type === 'dir' ? -1 : 1);
    return sendPrivateCachedJson(request, reply, { cwd: session.cwd, path: resolved.relative, entries });
  });

  /**
   * 轻量元数据探测：仅调用 stat()（不读文件内容），配合 ETag / 304 供副屏预览在前台检测外部或工具修改。
   * 复用与 /fs/read 完全一致的会话鉴权、realpath 越界与敏感文件黑名单校验。
   */
  app.get<{ Params: { id: string }; Querystring: { path?: string } }>('/api/sessions/:id/fs/stat', async (request, reply) => {
    const { resolved, info } = await resolveReadableTarget(request, runtime, options);
    const isDir = info.isDirectory();
    if (!isDir && !info.isFile()) {
      throw new RuntimeError('NOT_A_FILE', '目标不是文件', 400);
    }
    const size = isDir ? 0 : Number(info.size);
    const mtimeMs = Number(info.mtimeMs);
    return sendPrivateCachedJson(request, reply, {
      kind: isDir ? ('directory' as const) : ('file' as const),
      path: resolved.relative || resolved.absolute,
      size,
      mtime: info.mtime.toISOString(),
      mtimeMs,
      version: statVersionTag(info)
    });
  });

  app.get<{ Params: { id: string }; Querystring: { path?: string; format?: string; download?: string; hidden?: string; v?: string } }>('/api/sessions/:id/fs/read', async (request, reply) => {
    const { session, role, sessionRoots, realCwd, resolved, info } = await resolveReadableTarget(request, runtime, options);
    const fileSize = Number(info.size);

    const wantDownload = request.query.download === '1' || request.query.download === 'true';

    if (info.isDirectory()) {
      if (wantDownload) {
        throw new RuntimeError('NOT_A_FILE', '目录不支持直接下载', 400);
      }
      const includeHidden = request.query.hidden === '1' || request.query.hidden === 'true';
      let dirents;
      try { dirents = await readdir(resolved.absolute, { withFileTypes: true }); }
      catch (error) { badPath(error); }

      let hiddenCount = 0;
      const candidates = [];
      for (const dirent of dirents) {
        if (dirent.name === '.DS_Store') continue;
        const isHidden = dirent.name.startsWith('.');
        if (isHidden) {
          hiddenCount++;
          if (!includeHidden) continue;
        }
        candidates.push(dirent);
      }

      // 先按目录优先 + 名称排序后再截断，避免超大目录先 stat 全量条目导致卡死。
      candidates.sort((left, right) => {
        const leftDir = left.isDirectory();
        const rightDir = right.isDirectory();
        if (leftDir !== rightDir) return leftDir ? -1 : 1;
        return compareEntryName(left.name, right.name);
      });

      const limit = Math.max(1, options.maxDirEntries ?? DEFAULT_MAX_DIR_ENTRIES);
      const totalCount = candidates.length;
      const sliced = candidates.slice(0, limit);
      const useAbsoluteEntryPath = !realCwd || !(resolved.absolute === realCwd || resolved.absolute.startsWith(`${realCwd}${sep}`));
      const entries: FsDirectoryEntry[] = [];

      await Promise.all(sliced.map(async dirent => {
        const entryAbs = join(resolved.absolute, dirent.name);
        const entryPath = useAbsoluteEntryPath
          ? entryAbs
          : (resolved.relative ? `${resolved.relative}/${dirent.name}` : dirent.name);
        try {
          const entryStat = await stat(entryAbs);
          entries.push({
            name: dirent.name,
            path: entryPath,
            kind: entryStat.isDirectory() ? 'directory' : 'file',
            size: entryStat.isDirectory() ? 0 : entryStat.size,
            mtime: entryStat.mtime.toISOString()
          });
        } catch {
          // 权限错误、悬空软链或竞态删除：保留基本目录项信息或跳过。
          if (!dirent.isSymbolicLink()) {
            entries.push({
              name: dirent.name,
              path: entryPath,
              kind: dirent.isDirectory() ? 'directory' : 'file',
              size: 0,
              mtime: ''
            });
          }
        }
      }));

      entries.sort((left, right) => {
        if (left.kind !== right.kind) return left.kind === 'directory' ? -1 : 1;
        return compareEntryName(left.name, right.name);
      });

      const parentAbs = dirname(resolved.absolute);
      let parentPath: string | null = null;
      if (parentAbs !== resolved.absolute && !isSensitivePath(parentAbs)) {
        const parentAllowed = role === 'master' || isRealPathWithinRoots(parentAbs, sessionRoots ?? []);
        if (parentAllowed) {
          if (realCwd && (parentAbs === realCwd || parentAbs.startsWith(`${realCwd}${sep}`))) {
            parentPath = relative(realCwd, parentAbs) || realCwd;
          } else {
            parentPath = parentAbs;
          }
        }
      }

      return sendPrivateCachedJson(request, reply, {
        kind: 'directory' as const,
        cwd: session.cwd,
        path: resolved.relative || resolved.absolute,
        absolutePath: resolved.absolute,
        parentPath,
        entries,
        totalCount,
        truncated: totalCount > entries.length,
        hiddenCount,
        includeHidden
      });
    }

    if (!info.isFile()) throw new RuntimeError('NOT_A_FILE', '目标不是文件', 400);

    const filename = basename(resolved.absolute);
    const isSvg = filename.toLowerCase().endsWith('.svg');
    const wantText = request.query.format === 'text';

    if (wantDownload) {
      const contentType = imageMimeForName(filename)
        ?? mediaMimeForName(filename)
        ?? (filename.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream');
      reply.header('Content-Type', contentType);
      reply.header('Content-Length', String(fileSize));
      reply.header('Content-Disposition', contentDispositionAttachment(filename));
      reply.header('X-Content-Type-Options', 'nosniff');
      if (isSvg) reply.header('Content-Security-Policy', 'sandbox');
      reply.header('Cache-Control', 'private, no-store');
      return reply.send(createReadStream(resolved.absolute));
    }

    const baseKind = previewKindForName(filename);
    const effectiveKind = wantText && (baseKind === 'text' || isSvg) ? 'text' : baseKind;

    if (effectiveKind === 'unsupported') {
      throw new RuntimeError('UNSUPPORTED_PREVIEW', '不支持预览的文件类型，请在终端中查看或下载', 415);
    }
    if (effectiveKind === 'video' || effectiveKind === 'audio') {
      if (fileSize > maxMediaPreviewBytes) {
        throw new RuntimeError('FILE_TOO_LARGE', `音视频文件超过 500MB 预览上限（实际 ${fileSize} 字节），请下载或用本机播放器查看`, 415);
      }
      const contentType = mediaMimeForName(filename) ?? 'application/octet-stream';
      const mediaEtag = `W/"m-${statVersionTag(info)}"`;
      reply.header('Content-Type', contentType);
      reply.header('Accept-Ranges', 'bytes');
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('Cache-Control', 'private, no-cache');
      reply.header('ETag', mediaEtag);
      reply.header('Last-Modified', info.mtime.toUTCString());
      const rangeHeader = typeof request.headers.range === 'string' ? request.headers.range : undefined;
      if (!rangeHeader && matchesIfNoneMatch(request.headers['if-none-match'], mediaEtag)) {
        return reply.code(304).send();
      }
      if (rangeHeader) {
        const parsed = parseSingleByteRange(rangeHeader, fileSize);
        if (parsed === 'invalid') {
          reply.code(416);
          reply.header('Content-Range', `bytes */${fileSize}`);
          return reply.send();
        }
        if (parsed) {
          reply.code(206);
          reply.header('Content-Range', `bytes ${parsed.start}-${parsed.end}/${fileSize}`);
          reply.header('Content-Length', String(parsed.end - parsed.start + 1));
          return reply.send(createReadStream(resolved.absolute, { start: parsed.start, end: parsed.end }));
        }
      }
      reply.header('Content-Length', String(fileSize));
      return reply.send(createReadStream(resolved.absolute));
    }

    const maxBytes = effectiveKind === 'text' ? maxTextPreviewBytes : maxDocumentPreviewBytes;
    if (fileSize > maxBytes) {
      throw new RuntimeError('FILE_TOO_LARGE', `文件超过 ${effectiveKind === 'text' ? '1MB' : '20MB'} 预览上限（实际 ${fileSize} 字节），请在终端中查看或下载`, 415);
    }

    const buffer = await readFile(resolved.absolute);
    if (effectiveKind === 'image' || effectiveKind === 'pdf') {
      const etag = computeWeakEtag(buffer);
      reply.header('Content-Type', effectiveKind === 'pdf' ? 'application/pdf' : imageMimeForName(filename) ?? 'application/octet-stream');
      reply.header('X-Content-Type-Options', 'nosniff');
      if (isSvg) reply.header('Content-Security-Policy', 'sandbox');
      reply.header('Cache-Control', 'private, no-cache');
      reply.header('ETag', etag);
      reply.header('Last-Modified', info.mtime.toUTCString());
      if (matchesIfNoneMatch(request.headers['if-none-match'], etag)) {
        return reply.code(304).send();
      }
      return reply.send(buffer);
    }

    if (isBinaryBuffer(buffer)) {
      throw new RuntimeError('BINARY_FILE', '检测到二进制文件内容，暂不支持文本预览，请下载查看', 415);
    }
    return sendPrivateCachedJson(request, reply, {
      kind: 'file' as const,
      cwd: session.cwd,
      path: resolved.relative,
      size: fileSize,
      mtime: info.mtime.toISOString(),
      content: buffer.toString('utf8')
    });
  });

  /**
   * 本机目录选择器接口（Linux / 浏览器端导入项目时可视化浏览目录）：
   * 仅限 master 会话调用，严禁 session 分享链接访问；屏蔽敏感目录并标注是否为 Git 仓库。
   */
  app.get<{ Querystring: { path?: string; hidden?: string } }>('/api/fs/dirs', async request => {
    const claim = (request as unknown as { webClaim?: { kind: 'master' | 'session' } }).webClaim;
    if (claim?.kind === 'session') {
      throw new RuntimeError('FORBIDDEN', '会话分享链接无权浏览本机目录', 403);
    }
    const homeDir = options.homeDir ?? homedir();
    const rawPath = (request.query.path ?? '').trim();
    const targetInput = !rawPath || rawPath === '~'
      ? homeDir
      : (rawPath.startsWith('~/') || rawPath.startsWith('~\\'))
        ? join(homeDir, rawPath.slice(2))
        : rawPath;
    if (!isAbsolute(targetInput)) {
      throw new RuntimeError('INVALID_PATH', '目录路径必须为绝对路径或以 ~ 开头', 400);
    }
    if (isSensitivePath(targetInput)) {
      throw new RuntimeError('SENSITIVE_FILE_BLOCKED', '禁止浏览敏感目录', 403);
    }
    let realTarget: string;
    try { realTarget = realpathSync(targetInput); }
    catch (error) { badPath(error); }
    if (isSensitivePath(realTarget)) {
      throw new RuntimeError('SENSITIVE_FILE_BLOCKED', '禁止浏览敏感目录', 403);
    }
    let info;
    try { info = await stat(realTarget); }
    catch (error) { badPath(error); }
    if (!info.isDirectory()) {
      throw new RuntimeError('NOT_A_DIRECTORY', '目标路径不是目录', 400);
    }

    const includeHidden = request.query.hidden === '1' || request.query.hidden === 'true';
    let dirents;
    try { dirents = await readdir(realTarget, { withFileTypes: true }); }
    catch (error) { badPath(error); }

    // 先按名称排序再截断，保证大目录下返回确定性前 N 个子目录，避免受底层文件系统 readdir 顺序影响。
    const sortedDirents = [...dirents].sort((a, b) => compareEntryName(a.name, b.name));
    const entries: Array<{ name: string; path: string; isGitRepo: boolean }> = [];
    const maxEntries = options.maxDirEntries ?? DEFAULT_MAX_DIR_ENTRIES;
    for (const dirent of sortedDirents) {
      if (!includeHidden && dirent.name.startsWith('.')) continue;
      if (dirent.name === 'node_modules') continue;
      const childPath = join(realTarget, dirent.name);
      if (isSensitivePath(childPath)) continue;
      let isDir = dirent.isDirectory();
      let gitCheckRoot = childPath;
      if (!isDir && dirent.isSymbolicLink()) {
        // 符号链接必须 realpath 后再复核敏感目录黑名单，防止软链指向 ~/.ssh / ~/.gnupg 等目录被枚举或探测 .git。
        try {
          const realChild = realpathSync(childPath);
          if (isSensitivePath(realChild)) continue;
          isDir = (await stat(realChild)).isDirectory();
          gitCheckRoot = realChild;
        } catch {
          isDir = false;
        }
      }
      if (!isDir) continue;
      let isGitRepo = false;
      try {
        await stat(join(gitCheckRoot, '.git'));
        isGitRepo = true;
      } catch { /* not a git repo */ }
      entries.push({ name: dirent.name, path: childPath, isGitRepo });
      if (entries.length >= maxEntries) break;
    }

    const parentCandidate = dirname(realTarget);
    const parent = parentCandidate !== realTarget && !isSensitivePath(parentCandidate) ? parentCandidate : null;
    return {
      path: realTarget,
      parent,
      home: homeDir,
      entries
    };
  });

  await registerFsHtmlPreviewRoute(app, runtime, options);
}
